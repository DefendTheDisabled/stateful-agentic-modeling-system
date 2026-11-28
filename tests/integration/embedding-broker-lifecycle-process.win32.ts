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
 * - **§4.8 step 5 — the eager worker start.** `runSupervisor` starts the worker at its own
 *   start, under §4.11.6's posture gate, and a real client gets a vector. Measured with two
 *   confusable controls in the first block: a worker that never reports READY refuses the
 *   start and writes no marker, and a blocked posture refuses `webgpu` while CPU proceeds.
 *
 *   *This bullet used to say step 5 was NOT implemented and a first request could not be
 *   served.* That was a characterization arm pinning a real gap; the gap was closed and the
 *   block now establishes the opposite, so the declaration is corrected rather than left to
 *   contradict the arms beneath it.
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
import { testInterpreterProof } from '../fixtures/broker-interpreter-fixture.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
const INTERPRETER_PROOF = await testInterpreterProof();
const SUPERVISOR_INTERPRETER_PROOF = await testInterpreterProof('sams-test');
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  createWindowsChannelAdapter,
  createWindowsCustodyBackend,
  resolveSingletonNames,
} from '../../src/embedding/broker/adapter-win32.js';
import * as w32 from '../../src/embedding/broker/ffi-win32.js';
import type { CustodyBackend, ProcessIdentity, ProcessLiveness } from '../../src/embedding/broker/custody-backend.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import {
  BACKGROUND_CLIENT_WAIT_MS,
  CROSS_GENERATION_FAILURE_COOLDOWN_MS,
  CROSS_GENERATION_FAILURE_THRESHOLD,
  CROSS_GENERATION_FAILURE_WINDOW_MS,
  EXIT_SUPERVISOR_CLEAN,
  EXIT_SUPERVISOR_START_REFUSED,
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_FATAL,
  WORKER_REPLACEMENT_BOUND,
} from '../../src/embedding/broker/constants.js';
import {
  createCustodyElectionLock,
  freshEndpointName,
  type ElectionLock,
} from '../../src/embedding/broker/election.js';
import {
  buildComparedCore,
  canonicalComparedCore,
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  type ComparedCore,
  type ExecutionProvider,
} from '../../src/embedding/broker/execution-profile.js';
import {
  electionBlock,
  initialGenerations,
  readEndpoint,
  readGenerations,
  readSupervisorExit,
  readToken,
  reconcilePriorGeneration,
  writeEndpoint,
  writeGenerations,
  writeToken,
  type GpuPosture,
} from '../../src/embedding/broker/failure-record.js';
import {
  DIAGNOSTICS_COUNTER_KEYS,
  DIAGNOSTICS_EVENT_CAPACITY,
  initialDiagnostics,
  readDiagnostics,
  writeDiagnostics,
} from '../../src/embedding/broker/diagnostics.js';
import {
  encodeResponseFrame,
  FrameReader,
  type DecodedFrame,
} from '../../src/embedding/broker/framing.js';
import {
  encodeSuccessHeader,
  encodeVectorPayload,
  generateToken,
  parseEmbeddingRequestBytes,
  parseWorkerRelease,
  type WorkerState,
} from '../../src/embedding/broker/protocol.js';
import {
  runSupervisor,
  Supervisor,
  type SupervisorDiagnostic,
  type SupervisorElectionLock,
  type WorkerDispatchOutcome,
  type WorkerHost,
} from '../../src/embedding/broker/supervisor.js';
import { dispatch as workerDispatch, type ModelProvider } from '../../src/embedding/broker/worker.js';
import {
  BrokerWorkerHost,
  type SpawnedChild,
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
 * The production teardown lease, and **the compile-time pin that keeps two declarations one
 * contract.**
 *
 * `supervisor.ts` declares {@link SupervisorElectionLock} structurally rather than importing
 * `election.ts`'s `ElectionLock`, because `election.ts` already imports `supervisor.ts` and
 * the reverse edge would close a module cycle (see that interface's own note). Two
 * declarations of one contract is exactly the drift this codebase keeps finding, so the
 * binding below is the guard: `tsc` fails if either shape moves. It is a type assertion with
 * a runtime value, not a comment.
 */
const productionElectionLock: SupervisorElectionLock = createCustodyElectionLock(custody);
/** …and the reverse direction. **No cast on either line** — a cast would compile whatever the
 *  shapes were, which is the failure mode this pin exists to avoid. */
const _electionLockShapesAgree: ElectionLock = productionElectionLock;
void _electionLockShapesAgree;

/**
 * The profile both sides agree on.
 *
 * `normalize: true`, so §4.6's `vectorContractViolation` L2 check is **live** on the client's
 * accept path. The fixture therefore emits genuine unit vectors rather than zeros — a
 * zero-vector fixture would be rejected by the real client and the failure would look like a
 * transport defect.
 */
/**
 * The JSON-safe half of the profile inputs, split out so a **child process** can rebuild the
 * identical `ComparedCore` without the parent serializing a built object.
 *
 * `sessionOptions` is deliberately absent: it is a shared constant, and both sides import
 * {@link RUNTIME_DEFAULT_SESSION_OPTIONS} rather than each carrying a copy that would have to
 * change in two places. §4.4 refuses on any difference, so a drift here is a `refused_profile`
 * with a null vector — never a wrong vector — but it would read as a broker defect.
 */
const PROFILE_INPUTS = {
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
} as const;

const PROFILE: ComparedCore = buildComparedCore({
  ...PROFILE_INPUTS,
  sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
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

// How many instances of this fixture ran BEFORE this one, counted from the shared log before
// this instance appends its own 'started' line. \`dieonce\` is the only mode that reads it: it
// needs the FIRST generation to reach READY and every LATER one to fail its start, which is
// the shape that drives a replacement-start loop without the eager start failing first.
const priorStarts = (() => {
  try {
    return fs.readFileSync(path.join(raw, 'worker.jsonl'), 'utf8')
      .split('\\n').filter((l) => l.includes('"event":"started"')).length;
  } catch { return 0; }
})();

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

      if (mode === 'noready' || (mode === 'dieonce' && priorStarts > 0)) {
        // **The confusable negative for the eager start.** Everything up to READY happens:
        // the process is alive, adopted, and honours the gate. Only READY never comes. So a
        // green positive arm cannot be explained by a rig that reports success regardless —
        // \`ensureStarted\` must fail on its READY deadline here, and the supervisor must
        // refuse to start rather than publishing a \`ready\` it never received.
        ev({ event: 'noready_hold' });
        continue;
      }

      // READY (4.8 step 7). Published only after the gate, exactly as production does.
      const ready = {
        status: 'ready',
        executionProfile: profile,
        canonicalProfile: ${JSON.stringify('__CANONICAL__')},
        runtimeFacts: {
          nativeInferenceBuild: { resolution: 'manifest_resolved' },
          // B1: the host now validates this strictly as a positive integer. Read from the
          // same environment key the real worker reads, rather than hardcoded, so this
          // fixture cannot satisfy a check the production worker would fail. An absent key
          // yields NaN and is rejected loudly, which is the correct failure here.
          hostLogicalProcessors: Number(process.env.NUMBER_OF_PROCESSORS),
        },
      };
      out(encodeResponseFrame(JSON.stringify(ready)));
      ev({ event: 'ready_written' });

      if (mode === 'diesolo' || mode === 'dieonce') {
        // 4.10's CRASH row: a worker that dies **on its own**, with no dispatch in flight and
        // nothing the supervisor did to it. Triggered by a file the arm writes rather than by
        // a timer, so the death happens at a moment the arm chose and cannot race the start.
        //
        // The trigger is UNLINKED before exiting, which makes it one-shot: the replacement
        // generation runs this same fixture with this same mode, and a surviving trigger
        // would kill it too - turning "one crash is replaced" into "the bound is exhausted".
        const trigger = path.join(R, 'die.txt');
        const poll = setInterval(() => {
          if (!fs.existsSync(trigger)) return;
          clearInterval(poll);
          try { fs.unlinkSync(trigger); } catch {}
          ev({ event: 'solo_exit', pid: process.pid });
          process.exit(${EXIT_WORKER_FATAL});
        }, 25);
      }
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
      // D-4: the echoed generation is the ONLY field that differs from the happy path, so a
      // rejection can be attributed to the echo revalidation and to nothing else. The bogus
      // value is a WELL-FORMED 32-lowercase-hex generation on purpose — a malformed one would
      // be refused by \`parseResponseHeader\` upstream and would test the parser instead of the
      // comparison.
      const echoed = mode === 'wronggen' ? 'b'.repeat(32) : generation;
      out(encodeResponseFrame(
        encodeSuccessHeader(request.requestId, echoed, vectors.length),
        encodeVectorPayload(vectors),
      ));
      ev({ event: 'responded', index: dispatchIndex, echoed });
    };

    if (delayMs > 0) setTimeout(respond, delayMs); else respond();
  }
});

// §4.9 step 2: \`host.stop()\` ends stdin and races the child's exit against a 2,000 ms timer
// (\`worker-host.ts:1631\`). A worker that exits at once makes that race resolve in ~50 ms, which
// collapses the retirement window to almost nothing. \`stophold.txt\` holds the exit so the
// window is the one the bound actually permits — needed by the §4.9 census arms, whose whole
// subject is what a client can do DURING a retirement.
const stopHold = (() => {
  try { return Number(fs.readFileSync(path.join(R, 'stophold.txt'), 'utf8').trim()); } catch { return 0; }
})();
process.stdin.on('close', () => {
  ev({ event: 'stdin_closed', stopHold });
  if (stopHold > 0) { setTimeout(() => { process.exit(0); }, stopHold); return; }
  process.exit(0);
});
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
 * A pid file the child writes **after** the event that spawned it.
 *
 * READY arrives before the grandchild has finished booting, so a bare {@link readPid} taken
 * at `ensureStarted()` reads `null` and the arm fails in ~100 ms with *"the fixture must have
 * spawned a grandchild"* — which reads as a fixture defect and is a synchronization gap.
 * Measured, not anticipated: G1 and G2 both failed this way on their first run.
 */
async function waitPid(dir: string, file: string, ms = 15_000): Promise<number | null> {
  await waitFor(() => readPid(dir, file) !== null, ms);
  return readPid(dir, file);
}

/**
 * LIVENESS, not openability — a terminated process stays `OpenProcess`-able while any handle
 * to it survives, so an identity-readability predicate reports a killed worker as alive.
 */
async function alive(pid: number): Promise<boolean> {
  const id = await custody.readProcessIdentity(pid);
  if (!id.ok) return false;
  const a = await custody.isProcessAlive(id.value);
  // Three-valued since BF-1. `unanswerable` is deliberately NOT alive here: this predicate
  // feeds `waitDead`, and treating an unreadable process as alive would hang every teardown.
  // The strong direction — never reporting an unanswerable process DEAD — is asserted
  // directly in the BF-1 arms rather than inferred from this convenience helper.
  return a.ok ? a.value === 'alive' : false;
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
  /** How long the fixture worker holds its exit after stdin closes. See `stophold.txt`. */
  readonly stopHoldMs?: number;
  /** Substituted for the real host, to observe the composition rather than the platform. */
  readonly workerOverride?: WorkerHost;
  /** §4.10's replacement bound, as the supervisor's count of start ATTEMPTS per episode. */
  readonly replacementBound?: number;
}

/**
 * Lay down one scenario's runtime directory: the fixture worker, its mode inputs, and the
 * generation pair a supervisor reads at start.
 *
 * Shared by {@link makeRig} (which composes `Supervisor` + host by hand) and
 * {@link makeRunRig} (which drives the real {@link runSupervisor}), so the two cannot drift
 * about what a scenario directory contains.
 */
function scaffoldScenario(name: string, options: RigOptions): { dir: string; endpoint: string } {
  const dir = makeRuntimeFolder(join(ROOT, name));
  mkdirSync(join(dir, 'run'), { recursive: true });
  mkdirSync(join(dir, 'raw'), { recursive: true });

  writeFileSync(join(dir, 'mode.txt'), options.mode);
  writeFileSync(join(dir, 'profile.json'), JSON.stringify(PROFILE));
  if (options.delayMs !== undefined) writeFileSync(join(dir, 'delay.txt'), String(options.delayMs));
  if (options.failAt !== undefined) writeFileSync(join(dir, 'failat.txt'), String(options.failAt));
  if (options.stopHoldMs !== undefined) writeFileSync(join(dir, 'stophold.txt'), String(options.stopHoldMs));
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
  return { dir, endpoint };
}

async function makeRig(name: string, options: RigOptions): Promise<Rig> {
  const { dir, endpoint } = scaffoldScenario(name, options);

  const identity = await custody.readProcessIdentity(process.pid);
  expect(identity.ok, 'this process must be identity-readable').toBe(true);
  if (!identity.ok) throw new Error('unreachable');

  const hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  const host = new BrokerWorkerHost(
    {
      workerEntry: join(dir, 'worker.mjs'),
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: join(dir, 'run'),
      cacheRoot: join(dir, 'cache'),
      // B1: the binding this host requests of its worker. A `worker.mjs` fixture loads no
      // model, so CPU is the honest declaration — and stating it is what keeps the host's
      // argv and its READY cross-check about one requested binding rather than a default.
      executionProvider: 'cpu',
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
      singletonScope: null,
      custodyDeadlineMs: options.custodyDeadlineMs,
      replacementBound: options.replacementBound,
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
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 5_000 },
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

/* ------------------------------------------------------------------------- */
/* The `runSupervisor` rig — the real composition root, driven in process      */
/* ------------------------------------------------------------------------- */

interface RunRigOptions extends RigOptions {
  readonly readyDeadlineMs?: number;
  readonly idleShutdownMs?: number;
  readonly executionProvider?: ExecutionProvider;
  readonly userAuthorizedGpu?: boolean;
  /** Written to `R/generations` as the election-lock holder would (§4.11.5). */
  readonly gpuPosture?: GpuPosture;
  /**
   * Substituted for {@link productionElectionLock} in the §4.9 teardown.
   *
   * **The default is the REAL primitive**, so an arm that says nothing about the lock still
   * exercises the production wiring. A substitute is used only where the *interleaving* is
   * the thing under test — a race cannot be constructed deterministically against a lease
   * whose grant time is the OS's to choose.
   */
  readonly electionLock?: SupervisorElectionLock;
  readonly teardownLockWaitMs?: number;
  /**
   * Stage-B seams for the **retirement handshake** (§4.9, lease-before-endpoint).
   *
   * Both exist so the *deferral* branch is reachable inside a test's patience. At production
   * values one round costs 3 × 5,000 ms of lease waiting plus a 5,000-ms floor, and a branch
   * that expensive to drive is a branch nothing asserts — the same argument
   * `teardownLockWaitMs` already carries one line above.
   */
  readonly teardownLeaseAttempts?: number;
  readonly retirementRetryMs?: number;
  /** §4.4's admission bounds, so the cap-refusal branch is deterministic rather than raced. */
  readonly maxPreHandshakeConnections?: number;
  readonly handshakeDeadlineMs?: number;
  /**
   * Write `R/diagnostics` before `runSupervisor` starts, as the elector does at §4.11.5
   * step 3½ — freeze row 5 lets only an elector under the lease CREATE the record, and
   * `runSupervisor` only ever *claims* one.
   *
   * **Off by default, deliberately.** Turning it on for every rig would put an
   * `atomicReplace` on the flush path of thirty-odd arms that say nothing about diagnostics,
   * changing their I/O for no assertion. Where it is off, `claimDiagnostics` reports `absent`,
   * `writer` stays null and every flush no-ops — which is the pre-existing behaviour those
   * arms were written against.
   */
  readonly provisionDiagnostics?: boolean;
  /** §7.2c's debounce window, shortened so the trailing write is observable inside an arm. */
  readonly diagnosticsDebounceMs?: number;
  /**
   * §4.10's custody deadline, forwarded to the composition root by mid-window patch 2.
   *
   * The existing wedge arm (block B) drives this through {@link makeRig}, which assembles a
   * `Supervisor` and host by hand and therefore has **no diagnostics writer at all** — so it
   * is structurally incapable of observing that the custody deadline is recorded as a
   * transition, in the way pass 11's hand-assembled rig was blind to the eager start.
   */
  readonly custodyDeadlineMs?: number;
}

interface RunRig {
  readonly dir: string;
  readonly endpoint: string;
  /** {@link runSupervisor}'s return — the process exit code a real entrypoint would use. */
  readonly exit: Promise<number>;
  /** Release the idle wait, so the arm controls when teardown begins. */
  readonly stop: () => void;
  readonly supEvents: SupervisorDiagnostic[];
  readonly hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
}

const runRigs: RunRig[] = [];

/**
 * Drive the **real composition root**, not a hand-assembled `Supervisor` + host.
 *
 * {@link makeRig} composes the two by hand and is right for arms about their *interaction*.
 * This one exercises {@link runSupervisor} itself — the posture gate, §4.8 step 5's eager
 * start, the teardown order and the exit class — which is where the pass-11 gap lived and
 * where a hand-assembled rig is structurally blind: it never calls the function that was
 * missing the start.
 *
 * `runSupervisor` returns an exit code rather than exiting, which is what makes this
 * possible in process at all (pass 9's decision).
 */
function makeRunRig(name: string, options: RunRigOptions): RunRig {
  const { dir, endpoint } = scaffoldScenario(name, options);

  // §4.11.6's posture lives in `R/generations`, written by the **election-lock holder**
  // before it spawns. This rig stands in for that holder. An absent record already reads as
  // `blocked` (`initialGenerations()` starts there, and an unreadable one falls back the
  // same way), so the default needs no write — writing it explicitly is what makes the
  // `allowed` control expressible at all.
  if (options.gpuPosture !== undefined) {
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: options.gpuPosture });
  }

  // §4.11.5 step 3½, by the same standing-in logic as the posture write above: freeze row 5
  // lets only an elector under the lease CREATE `R/diagnostics`, and `runSupervisor` only ever
  // claims one. Without this the claim is `absent`, the writer stays null, and every flush
  // no-ops — which is exactly what the counter arm must not silently be measuring.
  if (options.provisionDiagnostics === true) {
    writeDiagnostics(dir, initialDiagnostics({
      runtimeDirectory: dir,
      // `supplied`: this `R` is a Temp-rooted scenario directory, not one this process's
      // environment would derive. Claiming a real branch would be a false attribution in the
      // §4.3 forked-singleton detector.
      runtimeDirectoryBranch: 'supplied',
      endpoint,
      supervisorGeneration: 1,
      singletonScope: null,
      nowMs: Date.now(),
    }));
  }

  const supEvents: SupervisorDiagnostic[] = [];
  const hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];

  let stopResolve: () => void = () => { /* replaced synchronously below */ };
  const stopSignal = new Promise<void>((resolve) => { stopResolve = resolve; });

  const exit = runSupervisor(
    {
      runtimeDirectory: dir,
      endpoint,
      workerEntry: join(dir, 'worker.mjs'),
      cacheRoot: join(dir, 'cache'),
      buildIdentity: 'sams-test',
      // Since Stage B the provider travels on `args`, exactly as a spawn puts it on argv, so
      // this rig drives the same field the production path does. `?? 'cpu'` preserves every
      // existing arm's meaning: `runSupervisor` used to apply that default itself.
      executionProvider: options.executionProvider ?? 'cpu',
      // Phase D: and so does the idle window, for the same reason and by the same route. It
      // was `RunSupervisorOptions.idleShutdownMs` until the seventh flag landed; that option
      // is gone, so this rig now drives the field a spawned supervisor actually parses.
      //
      // **This move is itself the wiring assertion.** If `runSupervisor` read the window from
      // anywhere but `args`, every arm below that ends on idleness — the 1,200 ms window
      // sampled ~24 times — would instead wait the 300,000 ms production default and fail on
      // time rather than on a wrong value. Long by default because most arms end on `stop()`,
      // where an idle exit firing mid-arm would be an unexplained teardown rather than a result.
      idleShutdownMs: options.idleShutdownMs ?? 600_000,
    },
    { custody, channel, interpreterProof: SUPERVISOR_INTERPRETER_PROOF, electionLock: options.electionLock ?? productionElectionLock },
    {
      // The documented seam, one level up from `WorkerHostDependencies.outerTree`. This
      // process is not inside an outer job, and putting it in one would arm kill-on-close on
      // the **test runner** — pass 9's recorded hazard. The host emits
      // `outer_membership_unverified`, so a skipped check can never read as a passed one.
      outerTree: null,
      // Convention 1 / §4.8 step 4: every Stage-A real-process child builds its environment
      // here. `XDG_CACHE_HOME` is a PROTECTED_ENV_KEY, so the production allowlist would
      // hand an ORT child an empty cache.
      workerEnvironment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      readyDeadlineMs: options.readyDeadlineMs ?? 30_000,
      idlePollMs: 50,
      stopSignal,
      userAuthorizedGpu: options.userAuthorizedGpu,
      replacementBound: options.replacementBound,
      teardownLockWaitMs: options.teardownLockWaitMs,
      teardownLeaseAttempts: options.teardownLeaseAttempts,
      retirementRetryMs: options.retirementRetryMs,
      maxPreHandshakeConnections: options.maxPreHandshakeConnections,
      handshakeDeadlineMs: options.handshakeDeadlineMs,
      diagnosticsDebounceMs: options.diagnosticsDebounceMs,
      custodyDeadlineMs: options.custodyDeadlineMs,
      diagnostic: (event) => { supEvents.push(event); },
      workerDiagnostic: (event, detail) => { hostEvents.push({ event, detail }); },
    },
  );

  const rig: RunRig = {
    dir, endpoint, exit, supEvents, hostEvents,
    stop: () => { stopResolve(); },
  };
  runRigs.push(rig);
  return rig;
}

/**
 * Wait until a {@link makeRunRig} supervisor is actually serving.
 *
 * **Synchronization, not a weakened assertion**, and the distinction is worth stating because
 * the failure it fixes was misleading. {@link makeRunRig} deliberately does not await
 * `runSupervisor` — it holds the promise so the exit code stays assertable — so a client
 * connecting immediately races the endpoint bind. Without this wait the arms failed in ~45 ms
 * with a null vector, which reads exactly like *"the eager start does not work"* when the
 * real cause was that nothing had bound yet. A fast failure that resembles the defect under
 * test is the worst kind, so the wait is explicit and its result is asserted.
 *
 * Waiting on the host's `worker_ready` covers both facts: §4.8 orders the endpoint bind
 * strictly before the worker start, so READY implies a bound endpoint.
 */
function awaitServing(rig: RunRig, ms = 30_000): Promise<boolean> {
  return waitFor(() => rig.hostEvents.some((e) => e.event === 'worker_ready'), ms);
}

/** The refusal counterpart: no worker will ever be ready, so wait for the condition instead. */
function awaitUnavailable(rig: RunRig, ms = 15_000): Promise<boolean> {
  return waitFor(() => rig.supEvents.includes('worker_unavailable'), ms);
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
  // A `runSupervisor` rig owns its own teardown; releasing the idle wait is what starts it.
  // Awaiting the exit matters — an un-awaited supervisor outlives the file and Bun reaps it,
  // which reads as a mysterious "killed N dangling process" rather than as this file's doing.
  for (const rig of runRigs) {
    rig.stop();
    try { await rig.exit; } catch { /* already returned */ }
  }

  // The census fixtures: ask them to leave, release the custody handles, then sweep whatever
  // is still alive BY PID. Never by image name — the runner, this process and every fixture
  // are the same executable, so an image-name sweep would kill the suite running it.
  for (const name of ['census-cal', 'cap-census', 'retire-census']) {
    const d = join(ROOT, name);
    if (existsSync(d)) { try { writeFileSync(join(d, 'stop-successors'), '1'); } catch { /* gone */ } }
  }
  for (const dispose of censusDisposers) { try { await dispose(); } catch { /* already gone */ } }
  await sleep(200);
  for (const pid of spawnedCensusPids) {
    try {
      const id = await custody.readProcessIdentity(pid);
      // `=== 'alive'`, not truthiness: `isProcessAlive` is three-valued and `'dead'` is truthy.
      if (id.ok) {
        const a = await custody.isProcessAlive(id.value);
        if (a.ok && a.value === 'alive') process.kill(pid);
      }
    } catch { /* already gone */ }
  }

  await sleep(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

/* ========================================================================= */
/* A. §4.8 step 5 — the supervisor starts its worker, eagerly                 */
/* ========================================================================= */

describe('CP-063 §4.8 step 5 — the eager worker start', () => {
  /**
   * **This arm replaced a characterization arm that was green on the DEFECT.**
   *
   * Pass 11 measured that `runSupervisor` performed no worker start, deferring to
   * `BrokerWorkerHost.dispatch`'s `ensureStarted` — a deferral three committed gates made
   * unreachable, so health was never `ready` and no request was ever admitted (evidence
   * §26.1). The Principal decided the mechanism: the supervisor starts the worker at its own
   * start, and the lazy path survives only as §4.10's replacement after a verified death.
   *
   * **Why the old arm could not simply be left in place.** It drove {@link makeRig}, which
   * composes `Supervisor` + host by hand and never calls `runSupervisor` at all — so it
   * would have stayed green while the property it named (*"a fresh supervisor never starts
   * its worker"*) became false of the system. That is exactly an assertion whose passing is
   * not evidence of the property it names, and the repair is to drive the composition root
   * itself rather than a hand-assembly that structurally cannot observe it.
   */
  test.if(IS_WINDOWS)('runSupervisor starts the worker at its own start, and a real client gets a vector', async () => {
    const rig = makeRunRig('eager-start', { mode: 'echo' });
    expect(await awaitServing(rig), 'the supervisor must reach a ready worker').toBe(true);

    // A real client is the honest observer of "health reached `ready`": `client.ts` sends no
    // text unless the health object says `ready`, so a vector coming back cannot be
    // explained by anything short of a worker that started, adopted and reported READY.
    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const vectors = await client.embed({ kind: 'query', texts: ['hello'], serviceClass: 'foreground' });

    expect(vectors.length).toBe(1);
    expect(vectors[0], 'the eager start must yield a real vector').not.toBeNull();

    // The start happened through the production path, not by this arm performing it.
    const hostEventNames = rig.hostEvents.map((e) => e.event);
    expect(hostEventNames).toContain('worker_spawned');
    expect(hostEventNames).toContain('worker_adopted');
    expect(hostEventNames).toContain('worker_released');
    expect(hostEventNames).toContain('worker_ready');
    // The skipped outer-membership check stays VISIBLE as skipped (§13.5.2).
    expect(hostEventNames).toContain('outer_membership_unverified');
    expect(hostEventNames.indexOf('worker_adopted')).toBeLessThan(hostEventNames.indexOf('outer_membership_unverified'));

    // A real worker process ran and honoured the `go` gate before doing anything.
    const log = workerLog(rig.dir);
    expect(log.some((e) => e.event === 'started')).toBe(true);
    expect(log.some((e) => e.event === 'released')).toBe(true);
    expect(log.some((e) => e.event === 'ready_written')).toBe(true);

    // **The start PRECEDED the request**, which is the ordering §4.8 step 5 fixes and the one
    // the lazy path inverted. Both events are in the worker's own log, so the comparison is
    // between two facts recorded by the same instrument rather than across two clocks.
    const readyAt = log.findIndex((e) => e.event === 'ready_written');
    const dispatchedAt = log.findIndex((e) => e.event === 'dispatch');
    expect(readyAt).toBeGreaterThanOrEqual(0);
    expect(dispatchedAt).toBeGreaterThan(readyAt);

    await client.close();
    rig.stop();
    // §4.9's clean teardown: the exit class is `idle` and the marker says so.
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
    const marker = readSupervisorExit(rig.dir);
    expect(marker.status).toBe('ok');
    if (marker.status === 'ok') expect(marker.record.exitClass).toBe('idle');
  }, 180_000);

  /**
   * **The confusable negative, and it is confusable by construction.**
   *
   * Everything the positive arm exercises happens here too — the worker spawns, is adopted,
   * honours the gate and stays alive — and exactly one thing differs: READY never arrives. A
   * rig that reported success regardless would pass both halves, which is what makes this
   * the control rather than a second scenario.
   *
   * §4.11.5's write-ahead is what makes the **absence** of a marker load-bearing. A
   * supervisor that never served must not leave a clean `idle` marker, or
   * `reconcilePriorGeneration` classifies it `clean_idle`, leaves `failureCount` untouched,
   * and the next client elects straight into the same failure — the *"indefinite crash →
   * exit → restart loop invisible to each individual supervisor"* that record exists to close.
   */
  test.if(IS_WINDOWS)('CONTROL — a worker that never reports READY refuses the start and writes no marker', async () => {
    const rig = makeRunRig('eager-start-noready', { mode: 'noready', readyDeadlineMs: 4_000 });

    // No `stop()` here — this supervisor returns on its own, which is the point.
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_START_REFUSED);

    // The worker really did run and really did honour the gate; only READY is missing. Were
    // this to fail, the arm would be measuring a worker that never started rather than one
    // that started and never reported — a different property with the same green.
    const log = workerLog(rig.dir);
    expect(log.some((e) => e.event === 'released')).toBe(true);
    expect(log.some((e) => e.event === 'noready_hold')).toBe(true);
    expect(log.some((e) => e.event === 'ready_written')).toBe(false);

    expect(rig.hostEvents.map((e) => e.event)).toContain('worker_ready_timeout');

    // **No marker.** This is the assertion §4.11.5's cross-generation bound depends on.
    expect(readSupervisorExit(rig.dir).status).toBe('absent');
  }, 120_000);

  /**
   * §4.11.6's posture gate at the supervisor's own start — **row 18's start-side half**.
   *
   * Two halves in one arm, because the gate's whole content is the *difference* between them:
   *
   *   - a **CPU** profile under a `blocked` posture starts normally. §4.11.6 is explicit that
   *     *"CPU-profile successors are unaffected and start normally"*, and blocked is the
   *     Stage-A default — an absent or unreadable record reads `blocked` and
   *     `initialGenerations()` starts there, so a fresh machine cannot be permitted a GPU
   *     worker by mere absence.
   *   - a **webgpu** profile under the same posture **falls back to the CPU binding** and
   *     serves, reporting the fallback. (Superseded by CP-stm-106: see the arm's second half.)
   *
   * **Rev 45 corrected this arm's second half rather than weakening it.** It previously
   * required the webgpu request to be *refused* — unavailable condition published, nothing
   * spawned. That behaviour was retired: refuse-and-drain left embedding unavailable until an
   * explicit reset, while §4.10 already said *"a second device loss in that window records
   * blocked GPU posture and **starts CPU/q8 instead**."* The user's ruling is "one GPU retry,
   * then CPU", and the CPU half must happen without anyone selecting it.
   *
   * The pair still makes either half mean something, but the discriminator moved. Both halves
   * now serve, so serving alone proves nothing; what separates them is that **only the webgpu
   * request reports `gpu_fallback_cpu`**. A supervisor that ignored the posture entirely would
   * serve webgpu without reporting a fallback, and one that still refused would not serve at
   * all — so both failure directions remain visible.
   */
  test.if(IS_WINDOWS)('§4.11.6 / CP-106 — CPU proceeds under a blocked posture; webgpu stays webgpu and is never served by CPU', async () => {
    /* ---- CPU under `blocked`: starts normally ----------------------------- */
    const cpu = makeRunRig('posture-cpu', { mode: 'echo', gpuPosture: 'blocked' });
    expect(await awaitServing(cpu), 'a CPU successor must start under a blocked posture').toBe(true);
    const cpuSeam = new AvailabilitySeam();
    const cpuClient = makeClient(cpu.dir, cpuSeam);
    const cpuVectors = await cpuClient.embed({ kind: 'query', texts: ['cpu'], serviceClass: 'foreground' });
    expect(cpuVectors[0], 'a CPU profile is unaffected by a blocked posture').not.toBeNull();
    expect(cpu.hostEvents.map((e) => e.event)).toContain('worker_spawned');
    // CONTROL half: a CPU request under the same posture is not a fallback and must not be
    // reported as one. Without this, `gpu_fallback_cpu` fired unconditionally would satisfy
    // the webgpu half below and nothing would notice.
    expect(cpu.supEvents).not.toContain('gpu_fallback_cpu');
    await cpuClient.close();
    cpu.stop();
    await cpu.exit;

    /* ---- webgpu under the SAME posture: stays webgpu (CP-stm-106) ----------- */
    // CP-stm-106 G1 (§2.2, §2.8 "Removes: CPU fallback by mechanism", the GPU-only decision):
    // a historical `blocked` posture no longer changes the requested device
    // class. The supervisor launches the webgpu binding and reports no fallback. This fixture's
    // echo worker can only report the CPU profile, so the host refuses it as a cross-class binding
    // and the GPU service failure (the recovery path) is recorded instead of a CPU serve. Before
    // CP-106 this half fell back to cpu/q8 and served, reporting `gpu_fallback_cpu`; that is the
    // discriminator. The positive GPU serve is unit-level here (gpu-posture resolveStartBinding)
    // and native in CP-106's U4 gates.
    const gpu = makeRunRig('posture-gpu', {
      mode: 'echo', gpuPosture: 'blocked', executionProvider: 'webgpu',
    });
    expect(await waitFor(() => gpu.supEvents.includes('gpu_service_failed'), 30_000),
      'webgpu under a historical blocked posture must not be served by a CPU worker').toBe(true);
    expect(gpu.supEvents).not.toContain('gpu_fallback_cpu');
    expect(gpu.hostEvents.map((e) => e.event)).not.toContain('worker_ready');
    expect(gpu.hostEvents.find((e) => e.event === 'worker_binding_mismatch')?.detail)
      .toBe('requested=webgpu/fp16 reported=cpu/q8');
    // A worker really was spawned for the requested GPU binding: the gate did not simply refuse.
    expect(gpu.hostEvents.map((e) => e.event)).toContain('worker_spawned');

    gpu.stop();
    await gpu.exit;
  }, 180_000);
});

/* ========================================================================= */
/* A2. Phase D §7.2c — the composition root writes the connection counters    */
/* ========================================================================= */

/**
 * **The arm for the seam whose absence WAS field reading 1's defect.**
 *
 * The counters themselves are established over a real channel in
 * `embedding-broker-account-boundary.test.ts`, and the debounce rule on a fake clock in
 * `embedding-broker-diagnostics.test.ts`. Neither can observe the thing that actually failed
 * in the field: whether `runSupervisor` **passes** `connectionsChanged` into the supervisor
 * and routes it to a write. That dependency is optional — it has to be, since nine rigs
 * construct a `Supervisor` without it — so `tsc` cannot catch its omission, and a
 * hand-assembled rig is structurally blind to it in exactly the way pass 11's eager-start
 * arm was: it never calls the function that would be missing the wiring.
 *
 * Reading 1's symptom, stated as a falsification condition: if this arm's record shows the
 * counters unchanged across a served connection, the patch has not landed where it matters,
 * whatever the other two files report.
 */
describe('CP-063 Phase D §7.2c — runSupervisor writes connection counts to R/diagnostics', () => {
  test.if(IS_WINDOWS)('a served client moves the counters in the FILE, and closing moves them back', async () => {
    const rig = makeRunRig('diag-counters', {
      mode: 'echo',
      provisionDiagnostics: true,
      // Short, so the trailing write lands inside the arm rather than a quarter second after
      // each assertion. The rule itself is pinned at its production value elsewhere.
      diagnosticsDebounceMs: 100,
    });
    expect(await awaitServing(rig), 'the supervisor must reach a ready worker').toBe(true);

    const read = (): ReturnType<typeof readDiagnostics> => readDiagnostics(rig.dir);

    // ---- BEFORE: the record is claimed and the counters are ESTABLISHED at zero ----------
    //
    // `0`, not `null`. The elector wrote `null` (not established); a supervisor that has
    // claimed the record and flushed has counted, and counted nothing. Distinguishing the two
    // here is what makes the "after" comparison a change rather than a first appearance.
    const before = read();
    expect(before.status, 'runSupervisor must have CLAIMED the elector\u2019s record').toBe('ok');
    if (before.status !== 'ok') return;
    expect(before.record.writer).toBe('supervisor');
    for (const k of DIAGNOSTICS_COUNTER_KEYS) {
      expect(before.record[k], `${k} must be established, not null, once a supervisor has flushed`).toBe(0);
    }

    // ---- DURING: a real client, and the file learns about it ------------------------------
    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const vectors = await client.embed({ kind: 'query', texts: ['hello'], serviceClass: 'foreground' });
    expect(vectors[0], 'the arm needs a genuinely served connection, not merely an attempted one').not.toBeNull();

    expect(
      await waitFor(() => {
        const r = read();
        return r.status === 'ok' && (r.record.connectionsAdmitted ?? 0) >= 1;
      }, 10_000),
      'the composition root must route a connection change to a write — reading 1\u2019s defect',
    ).toBe(true);

    const during = read();
    if (during.status !== 'ok') throw new Error('expected ok');
    expect(during.record.connectionsAdmitted).toBeGreaterThanOrEqual(1);
    expect(during.record.connectionsLive).toBeGreaterThanOrEqual(1);
    expect(during.record.peakLive).toBeGreaterThanOrEqual(1);
    // `updatedAtMs` advancing is the *other* half of what reading 1 could not see: a record
    // frozen at `worker_ready` is indistinguishable from a supervisor that stopped serving.
    expect(during.record.updatedAtMs).toBeGreaterThan(before.record.updatedAtMs);

    // ---- AFTER: the close reaches the file too --------------------------------------------
    //
    // The direction that matters most for an operator: without a close notification the record
    // would report a busy supervisor forever after its last client left, which is reading 1's
    // defect wearing the opposite sign.
    await client.close();
    expect(
      await waitFor(() => {
        const r = read();
        return r.status === 'ok' && r.record.connectionsLive === 0;
      }, 10_000),
      'a close must reach the record',
    ).toBe(true);

    const after = read();
    if (after.status !== 'ok') throw new Error('expected ok');
    expect(after.record.connectionsLive).toBe(0);
    // The three counters diverge here, which is what shows they are three facts and not one
    // number rendered three times.
    expect(after.record.peakLive).toBe(during.record.peakLive);
    expect(after.record.connectionsAdmitted).toBe(during.record.connectionsAdmitted);

    rig.stop();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
  }, 180_000);

  test.if(IS_WINDOWS)('CONTROL: runSupervisor CLAIMS the record and never creates one', async () => {
    // Freeze row 5: only an elector under the lease may initialize it. Without this control the
    // arm above could be satisfied by a supervisor that writes a record into any `R` it finds
    // itself in — and the "before" state it asserts would then prove nothing about claiming.
    const rig = makeRunRig('diag-unclaimed', { mode: 'echo' });
    expect(await awaitServing(rig)).toBe(true);
    expect(readDiagnostics(rig.dir).status, 'no elector wrote one, so none may exist').toBe('absent');

    // And the supervisor serves normally regardless — a refused claim must never be fatal.
    const client = makeClient(rig.dir, new AvailabilitySeam());
    const vectors = await client.embed({ kind: 'query', texts: ['hello'], serviceClass: 'foreground' });
    expect(vectors[0], 'diagnostics must never be a precondition for serving').not.toBeNull();

    await client.close();
    rig.stop();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
  }, 180_000);
});

/* ========================================================================= */
/* A3. Phase D patch 2 — the composition root records generation transitions  */
/* ========================================================================= */

/**
 * **The wiring `tsc` cannot check, for the second time in two patches.**
 *
 * `DiagnosticsIssuance`'s carry-forward fields and `RunSupervisorOptions.custodyDeadlineMs` are
 * both OPTIONAL — they have to be, since nine rigs and every production caller omit some of
 * them — so a composition root that never records a transition compiles perfectly. That is
 * exactly the shape of reading 1's defect: the counters were correct, the schema was correct,
 * and nothing passed them anywhere.
 *
 * The pure rules (bound, de-duplication, carry-forward, the vocabulary, the content-free scan)
 * are established in `embedding-broker-diagnostics.test.ts` without a filesystem. What only
 * these arms can establish is that `runSupervisor` reaches `noteTransition` on the real paths
 * and that the result survives to the file.
 *
 * Falsification: if a supervisor retires or kills a wedged worker and `generationTransitions`
 * is empty in the record afterwards, the patch has not landed where reading 1b needed it,
 * whatever the pure arms report.
 */
describe('CP-063 Phase D patch 2 — runSupervisor writes transitions to R/diagnostics', () => {
  test.if(IS_WINDOWS)('a supervisor that retires on IDLENESS records `idle_retirement` with its pid', async () => {
    // The idle window is short so the retirement is caused by genuine idleness rather than by
    // the stop seam. That distinction matters: `rig.stop()` also reaches teardown, so an arm
    // that used it would establish that teardown records something — not that an idle
    // retirement does.
    const rig = makeRunRig('diag-retire', {
      mode: 'echo',
      provisionDiagnostics: true,
      idleShutdownMs: 1_200,
      diagnosticsDebounceMs: 100,
    });
    expect(await awaitServing(rig), 'the supervisor must reach a ready worker').toBe(true);

    // No client ever connects, so the idle window elapses on its own.
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);

    const read = readDiagnostics(rig.dir);
    expect(read.status, 'the record must OUTLIVE the supervisor — that is what it is for').toBe('ok');
    if (read.status !== 'ok') return;

    const reasons = read.record.generationTransitions.map((t) => t.reason);
    expect(reasons, 'reading 1b\u2019s question, now answerable').toContain('idle_retirement');

    const end = read.record.generationTransitions.find((t) => t.reason === 'idle_retirement')!;
    expect(end.generation).toBe(read.record.supervisorGeneration);
    // The pid is this process — the supervisor's own, which is the broker's tree by
    // construction. It is the handle for the orphan question reading 1b had to answer by hand
    // against a process listing.
    expect(end.byPid).toBe(process.pid);
    // The elector's `elected` entry is still there ahead of it: the log spans the generation
    // rather than recording only its last moment.
    expect(reasons[0]).toBe('elected');
    // And the marker and the record agree about how this generation ended. Two artefacts
    // disagreeing about one event would be worse than either alone — which is why the
    // transition is keyed on `durableExitClass`, the same value the marker carries.
    const marker = readSupervisorExit(rig.dir);
    expect(marker.status).toBe('ok');
    if (marker.status === 'ok') expect(marker.record.exitClass).toBe('idle');
  }, 180_000);

  test.if(IS_WINDOWS)('a CUSTODY-DEADLINE kill is recorded as `custody_deadline`', async () => {
    // Block B establishes the custody deadline's *behaviour* (draining, descendant death
    // verified, outstanding work failed) on a hand-assembled rig. This arm establishes only
    // that the composition root turns that event into a durable transition — the half block B
    // is structurally blind to, having no writer.
    //
    // The client shape is block B's, and for its reason: a `query` carries a 200 ms budget and
    // would give up long before a custody deadline fires, so the arm would fail on the client's
    // clock and read as "the deadline never fired". A 128-item background `document_batch` buys
    // the largest budget reachable.
    const CUSTODY_DEADLINE_MS = 2_000;
    const rig = makeRunRig('diag-custody', {
      mode: 'wedge',
      provisionDiagnostics: true,
      custodyDeadlineMs: CUSTODY_DEADLINE_MS,
      diagnosticsDebounceMs: 100,
    });
    expect(await awaitServing(rig), 'the wedge fixture must still reach READY before it wedges').toBe(true);

    const client = makeClient(rig.dir, new AvailabilitySeam());
    const texts = Array.from({ length: 128 }, (_, i) => `diag-wedge-${i}`);
    const started = Date.now();
    const vectors = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });
    const elapsed = Date.now() - started;

    // §4.10: outstanding work resolves `worker_failed`, surfaced as null.
    expect(vectors.every((v) => v === null)).toBe(true);
    // **The SUPERVISOR's deadline ended this, not the client's** — the discrimination block B
    // records. Without it the arm is satisfied by a client that merely timed out, and the
    // transition below could have come from something else entirely.
    expect(elapsed).toBeGreaterThanOrEqual(CUSTODY_DEADLINE_MS);
    expect(CUSTODY_DEADLINE_MS * 3).toBeLessThan(BACKGROUND_CLIENT_WAIT_MS);
    expect(rig.supEvents).toContain('worker_custody_deadline');

    expect(
      await waitFor(() => {
        const r = readDiagnostics(rig.dir);
        return r.status === 'ok' && r.record.generationTransitions.some((t) => t.reason === 'custody_deadline');
      }, 10_000),
      'the composition root must route the custody deadline to a transition',
    ).toBe(true);

    const read = readDiagnostics(rig.dir);
    if (read.status !== 'ok') throw new Error('expected ok');
    const entry = read.record.generationTransitions.find((t) => t.reason === 'custody_deadline')!;
    expect(entry.generation).toBe(read.record.supervisorGeneration);
    expect(entry.byPid).toBe(process.pid);

    await client.close();
    rig.stop();
    await rig.exit;
  }, 180_000);

  test.if(IS_WINDOWS)('served frames are COUNTED, and the ring keeps its lifecycle history', async () => {
    // Reading 1b measured `eventsDropped: 265` across five connections in 3 m 37 s: the ring
    // was holding one entry per inbound frame, so the lifecycle history the sixteen slots exist
    // for was gone within seconds of any traffic.
    //
    // The pure confusable negative in `embedding-broker-diagnostics.test.ts` establishes that
    // this volume WOULD evict the lifecycle events. This arm establishes that the production
    // composition root does not put them there — which is the claim about wiring, and the one
    // a reconstruction cannot make.
    const rig = makeRunRig('diag-frames', {
      mode: 'echo',
      provisionDiagnostics: true,
      diagnosticsDebounceMs: 100,
    });
    expect(await awaitServing(rig)).toBe(true);

    const client = makeClient(rig.dir, new AvailabilitySeam());
    // Comfortably more than the ring holds, so the OLD behaviour could not have kept a single
    // lifecycle event. Derived from the capacity rather than a bare literal, so a change to
    // the ring size cannot silently make this arm undiscriminating.
    const FRAMES = DIAGNOSTICS_EVENT_CAPACITY * 2;
    for (let i = 0; i < FRAMES; i += 1) {
      const v = await client.embed({ kind: 'query', texts: [`frame-${i}`], serviceClass: 'foreground' });
      expect(v[0], 'the arm needs genuinely served frames, not attempted ones').not.toBeNull();
    }

    expect(
      await waitFor(() => {
        const r = readDiagnostics(rig.dir);
        return r.status === 'ok' && (r.record.framesObserved ?? 0) >= FRAMES;
      }, 10_000),
      'the frames must be counted somewhere — they are not in the ring any more',
    ).toBe(true);

    const read = readDiagnostics(rig.dir);
    if (read.status !== 'ok') throw new Error('expected ok');

    // 1. The quantity is not lost, only relocated.
    expect(read.record.framesObserved).toBeGreaterThanOrEqual(FRAMES);
    // 2. And it is NOT in the ring.
    expect(read.record.events.map((e) => e.event)).not.toContain('frame_observed');
    // 3. The lifecycle history the ring is for survived the traffic — the property that was
    //    actually lost in the field.
    expect(read.record.events.map((e) => e.event)).toContain('worker_ready');
    // 4. `eventsDropped` now measures REAL lifecycle overflow rather than ordinary traffic,
    //    which is what makes it usable as a signal at all.
    expect(read.record.eventsDropped, 'ordinary traffic must not rotate the ring').toBe(0);

    // CALIBRATION: the events the ring DOES hold are still being recorded, so assertion 2 is
    // about `frame_observed` specifically and not about an empty or unwritten ring.
    expect(read.record.events.length).toBeGreaterThan(0);
    expect(read.record.connectionsAdmitted).toBeGreaterThanOrEqual(1);

    await client.close();
    rig.stop();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
  }, 180_000);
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
    // A 128-item `document_batch` buys the largest budget reachable and the deadline must sit
    // well inside it. **The figure is deliberately not restated here.** B5 measured the
    // per-item cost and replaced the formula; the 128-item budget was 6,000 ms before that.
    // Five comments and three source sites that had restated the old number were stranded by
    // the change without failing anything (F-2) — a retired value is safe to name as history,
    // a live one is not.
    //
    // **B5 (b) moved which budget this arm depends on, and the old comment named the wrong
    // one.** This request is submitted `background`, and `timeoutFor` is now class-dependent:
    // a background caller sends `batchTimeoutMs(128, binding)` as a *compute* budget but waits
    // `BACKGROUND_CLIENT_WAIT_MS` locally, because queueing is not charged to it. So the
    // quantity that could steal this arm's outcome is the local wait, not the wire budget.
    const CUSTODY_DEADLINE_MS = 2_000;
    const rig = await makeRig('wedge', { mode: 'wedge', custodyDeadlineMs: CUSTODY_DEADLINE_MS });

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
    // first draft had.
    //
    // **Both bounds are DERIVED here — Rev 44's item, and it is an assertion change rather
    // than a comment change, disclosed as such.** They were bare literals restating values
    // that live elsewhere: the 2,000 was the rig's own `custodyDeadlineMs` and the 6,000 was
    // the *retired* 128-item client budget, stranded by B5 without failing anything (F-2).
    // The quantity that actually determines `elapsed` is the custody deadline, so both bounds
    // derive from it. **The numbers are unchanged** — 2,000 and 2,000 x 3 = 6,000 — so this
    // repairs the coupling without loosening the arm.
    const TEARDOWN_ALLOWANCE = 3;
    expect(elapsed).toBeGreaterThanOrEqual(CUSTODY_DEADLINE_MS);
    expect(elapsed).toBeLessThan(CUSTODY_DEADLINE_MS * TEARDOWN_ALLOWANCE);

    // The discrimination the old 6,000 carried by coincidence, now asserted: a client timeout
    // CANNOT produce an elapsed inside that window, because this `background` caller waits
    // `BACKGROUND_CLIENT_WAIT_MS`. Stated as a relation between the two live constants, so a
    // change to either fails here rather than silently making the arm undiscriminating — the
    // way the retired 6,000 would have if the client budget had moved *down* instead of up.
    expect(CUSTODY_DEADLINE_MS * TEARDOWN_ALLOWANCE).toBeLessThan(BACKGROUND_CLIENT_WAIT_MS);

    // The custody deadline fired and the worker was declared dead. **The health read that
    // stood here is gone deliberately**: it sampled `draining` *after* the batch returned,
    // which could only ever pass while the flag was a latch that never reset. Now that it is
    // a genuine window bounded by the terminate result, this point in time is past it — the
    // observed value here is `starting`, the host having no generation. The ordering claim
    // moved to the in-process arm that reads health from inside `terminate()`.
    expect(rig.supEvents).toContain('worker_custody_deadline');
    expect(rig.supEvents).toContain('worker_failed');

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

    /* ---- §4.10: the wedged case proceeds AS FOR A CRASH ------------------- */
    //
    // **This block previously asserted the ABSENCE of a replacement, as a recorded
    // divergence — and it is inverted here rather than deleted, because that is what the
    // note asked for.** `supervisor.ts` set `draining` at the deadline and never reset it, so
    // one wedged dispatch left the supervisor permanently draining: every later request
    // refused `unavailable`, the pump returned at its first line forever, `ensureStarted` was
    // never reached, and no replacement generation was ever started (evidence §26.3). §4.10
    // requires the opposite — *"proceeds as for a crash"*, the gated start into a **fresh**
    // inner job. The old arm's words were *"so a future fix fails this arm loudly rather than
    // silently satisfying it."* It did fail loudly; this is the repaired property.
    //
    // `draining` is now a **window** bounded by the terminate result, and a verified death
    // starts a replacement. DD-10 still gates it: an unverified death publishes the
    // unavailable condition instead, which is asserted in the in-process arms where the
    // terminate outcome can be controlled.
    expect(rig.supEvents).toContain('worker_replacement_started');

    // A SECOND generation exists, and it is a DIFFERENT one. Counting spawns alone would be
    // satisfied by a retry that reused the same generation id; distinct ids are what make
    // this a replacement rather than a restart of the same one.
    expect(await waitFor(() => rig.hostEvents.filter((e) => e.event === 'worker_ready').length >= 2)).toBe(true);
    const releases = rig.hostEvents.filter((e) => e.event === 'worker_released').map((e) => e.detail);
    expect(releases.length).toBeGreaterThanOrEqual(2);
    expect(new Set(releases).size, 'each generation must carry its own id').toBe(releases.length);

    // The fixture observed two separate worker PROCESSES start — the host's own events and
    // the worker's own log are two instruments agreeing, not one restated.
    expect(rig.hostEvents.filter((e) => e.event === 'worker_spawned').length).toBeGreaterThanOrEqual(2);
    expect(workerLog(rig.dir).filter((e) => e.event === 'started').length).toBeGreaterThanOrEqual(2);

    // Health RECOVERED. This is the observable that was impossible before the fix: a
    // supervisor that has survived a custody deadline serves again.
    //
    // The failure message carries what this arm knows, because a bare `false` here is
    // indistinguishable between "never replaced", "replaced and re-wedged into the bound",
    // and "replaced but stuck on a condition" — three different findings (convention 10).
    const recovered = await waitFor(() => rig.supervisor.health().state === 'ready');
    expect(
      recovered,
      `health did not recover: state=${rig.supervisor.health().state}`
      + ` deadlines=${rig.supEvents.filter((e) => e === 'worker_custody_deadline').length}`
      + ` unavailable=${rig.supEvents.includes('worker_unavailable')}`
      + ` spawns=${rig.hostEvents.filter((e) => e.event === 'worker_spawned').length}`
      + ` readies=${rig.hostEvents.filter((e) => e.event === 'worker_ready').length}`
      + ` boundReached=${rig.hostEvents.some((e) => e.event === 'replacement_bound_reached')}`,
    ).toBe(true);

    // **The `draining`-before-termination ORDERING is not asserted here, and that is a
    // deliberate relocation rather than a dropped clause.** It was previously read after the
    // batch returned, which worked only because the flag was a latch that never reset. Now
    // that it is a genuine window, a post-hoc read races the terminate, and a poller sampling
    // it would be a flaky instrument whose failure would be blamed on custody. The ordering
    // is asserted deterministically instead, in the in-process arm whose `terminate()` reads
    // health from INSIDE the window — a strictly stronger instrument than the sampled read
    // this replaces.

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
    // Same shape as the arm above — 128-item batch, whatever client budget
    // `batchTimeoutMs(128, 'cpu/q8')` yields — with exactly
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

    // **THE CLASS NOW REACHES THE DISPATCH OUTCOME — this is the repaired divergence.**
    //
    // Pass 11 measured that it did not, 2/2: `onWorkerGone` is first-caller-wins and the
    // child's stdout close beats `child.exited`, so exits 70 and 73 both resolved the waiter
    // with `'worker closed the channel'` and the `EXIT_TERMINAL_GUARD` mapping was
    // effectively unreachable here. §4.8a's obligation held either way, but §4.10's GPU
    // posture branches on *which* death occurred, and that distinction survived only on the
    // diagnostic. The channel close now waits a bounded grace for the exit code first.
    if (outcome.status === 'worker_failed') expect(outcome.detail).toBe('terminal_guard');

    // The diagnostic still carries it too — two instruments agreeing, not one restated.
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
    // asserting nothing about the class.
    //
    // **And the dispatch outcome is now where that separation is visible.** Until this pass
    // both codes produced the identical close-route detail, so this control could only
    // discriminate on the diagnostic; asserting the outcome detail here is what proves the
    // grace classifies rather than merely delays. A single-arm version of this would still
    // be satisfiable by a mapping that returned `terminal_guard` for everything.
    if (outcome.status === 'worker_failed') {
      expect(outcome.detail).toBe(`exit ${EXIT_WORKER_FATAL}`);
      expect(outcome.detail).not.toBe('terminal_guard');
    }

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
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      // Reports `ready` from construction and owns no process: nothing to start. This arm is
      // about the two idle INPUTS the supervisor maintains, not about starting anything.
      ensureStarted: async () => { /* already 'ready' */ },
      onUnexpectedDeath: () => { /* owns no process; nothing can die */ },
      dispatch: async ({ texts }): Promise<WorkerDispatchOutcome> => {
        // Sampled from INSIDE the dispatch: after this returns the parent settles, so a
        // sample taken afterwards could never observe a non-zero count.
        sampledDuringDispatch = rig.supervisor.outstandingParentCount();
        return {
          status: 'ok',
          // The same value this stub's own `generation()` reports, so it cannot be
          // internally inconsistent about which model owner produced the result.
          generation: 'd'.repeat(32),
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
    // waits out its `batchTimeoutMs(128, ...)` budget and returns the same 128 nulls, with the
    // same single event and the same two dispatches. All-null is reached by BOTH routes, so all-null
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

/* ========================================================================= */
/* F. §4.10 — the `draining` WINDOW, and the two branches off a worker death  */
/* ========================================================================= */

/**
 * These drive a real `Supervisor` over an **injected** `WorkerHost`, because the properties
 * here are about *what the supervisor decides* when a terminate returns a particular way —
 * and a real custody backend cannot be made to report an unverified death, or a replacement
 * failure, on demand. That is the same reasoning `worker.ts` exports its dispatch seam for.
 *
 * A 128-item `document_batch` is used throughout rather than a `query`: `client.ts` uses
 * `timeoutFor(kind, n)` as both its own timer and the supervisor's `remainingBudgetMs`, and
 * `EMBEDDING_QUERY_TIMEOUT_MS` is **200 ms** — far too short for a custody deadline to fire
 * inside. The batch form peaks at `batchTimeoutMs(128, 'cpu/q8')`, which B5 measured and
 * which is orders above a 300 ms deadline; naming the function rather than its value is what
 * keeps this true across the next measurement (F-2).
 */
describe('CP-063 §4.10 — the draining window and its branches', () => {
  /**
   * **The `draining`-before-termination ordering, asserted deterministically.**
   *
   * §4.4 and §4.11.4 require a worker past its custody deadline to report `draining` rather
   * than `ready`, *before* the tree is terminated — that ordering is what lets §4.11.4 see a
   * wedged supervisor without licensing a monitor to kill live ones.
   *
   * Row 17 previously asserted this by reading health *after* the batch returned, which only
   * worked because `draining` was a latch that never reset. Reading it from **inside**
   * `terminate()` is strictly stronger: it samples the one instant the window is open, and
   * it cannot be satisfied by a flag that is merely never cleared.
   *
   * The second half is the control that makes the first mean something: once the replacement
   * is ready the supervisor serves again, so the arm distinguishes *a window* from *a latch*.
   */
  test.if(IS_WINDOWS)('health is draining INSIDE terminate, and ready again after the replacement', async () => {
    let ready = true;
    // A HOLDER, not a `let`. TypeScript narrows a `let` from its initializer and does not
    // account for assignments made inside a nested function, so `healthInsideTerminate` read
    // as `null` at the assertion below and `toBe('draining')` was a COMPILE ERROR — measured,
    // with a probe that also refuted the obvious fix: re-annotating the declaration (even as
    // the exact `WorkerState | null` union) narrows identically. A property access is not
    // narrowed that way. Typed `WorkerState`, not `string`, so a typo'd literal below is a
    // compile error rather than an assertion that can never pass.
    const observed: { healthInsideTerminate: WorkerState | null } = { healthInsideTerminate: null };
    let ensureStartedCalls = 0;

    const stub: WorkerHost = {
      state: () => (ready ? 'ready' : 'starting'),
      generation: () => (ready ? 'f'.repeat(32) : null),
      executionProfile: () => (ready ? PROFILE : null),
      runtimeFacts: () => (ready ? { nativeInferenceBuild: { resolution: 'manifest_resolved' } } : null),
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      ensureStarted: async () => { ensureStartedCalls += 1; ready = true; },
      // The custody-deadline route, so nothing fires this. Block G drives the crash route.
      onUnexpectedDeath: () => { /* deadline route only */ },
      // Never resolves: the custody deadline is the only thing that can end this dispatch.
      dispatch: () => new Promise<WorkerDispatchOutcome>(() => { /* wedged */ }),
      terminate: async () => {
        // THE MEASUREMENT — taken at the one instant the window is open.
        observed.healthInsideTerminate = rig.supervisor.health().state;
        ready = false;
        return { terminated: true, deathVerified: true };
      },
    };

    const rig = await makeRig('window-ordering', {
      mode: 'echo', custodyDeadlineMs: 300, workerOverride: stub,
    });

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `w-${i}`);
    const vectors = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });
    expect(vectors.every((v) => v === null)).toBe(true);

    // The ordering, from inside the window.
    expect(observed.healthInsideTerminate, 'health must be `draining` while the tree is being terminated').toBe('draining');

    // §4.10's *"proceeds as for a crash"*: a replacement was started on the VERIFIED death.
    expect(rig.supEvents).toContain('worker_replacement_started');
    expect(await waitFor(() => ensureStartedCalls === 1)).toBe(true);

    // **The window CLOSED.** A latch would leave this `draining` forever — the pass-11
    // defect — so this assertion is the one that separates the two.
    expect(await waitFor(() => rig.supervisor.health().state === 'ready')).toBe(true);
    expect(rig.supEvents).not.toContain('worker_unavailable');

    await client.close();
    await teardown(rig);
  }, 120_000);

  /**
   * **DD-10 — an unverified death never licenses a replacement.**
   *
   * The confusable negative for the arm above: one variable changes, `deathVerified`, and
   * the supervisor must publish the unavailable condition instead of replacing. §4.11.4's
   * monitor then repairs the tree from outside, which is only possible because health is not
   * `ready` — a supervisor that quietly sat at `starting` would be one §4.11.4 forbids
   * repairing while a model process it cannot account for is still alive.
   */
  test.if(IS_WINDOWS)('CONTROL — an unverified death publishes the condition and starts nothing', async () => {
    let ensureStartedCalls = 0;

    const stub: WorkerHost = {
      state: () => 'ready',
      // 32 lowercase HEX — the pinned `workerGeneration` shape. A non-hex filler here is
      // rejected by the client's health validation, and the resulting failure presents as
      // "the custody deadline never fired" rather than as bad test data.
      generation: () => 'a'.repeat(32),
      executionProfile: () => PROFILE,
      runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      ensureStarted: async () => { ensureStartedCalls += 1; },
      onUnexpectedDeath: () => { /* deadline route only; G4 drives the crash route */ },
      dispatch: () => new Promise<WorkerDispatchOutcome>(() => { /* wedged */ }),
      // The ONE variable: death could not be verified.
      terminate: async () => ({ terminated: true, deathVerified: false }),
    };

    const rig = await makeRig('window-unverified', {
      mode: 'echo', custodyDeadlineMs: 300, workerOverride: stub,
    });

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `u-${i}`);
    const healthBefore = rig.supervisor.health();
    await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    expect(
      rig.supEvents,
      `healthBefore=${JSON.stringify({ s: healthBefore.state, p: healthBefore.executionProfile !== null })}`
      + ` healthAfter=${rig.supervisor.health().state} events=${rig.supEvents.join(',')}`,
    ).toContain('worker_unavailable');
    expect(rig.supEvents).not.toContain('worker_replacement_started');

    // **Nothing was started.** The load-bearing half: publishing the condition while still
    // replacing would satisfy the event assertions above and violate DD-10.
    await sleep(200);
    expect(ensureStartedCalls).toBe(0);

    // Non-ready, and it stays that way — the stub still reports `ready`, so this can only be
    // the supervisor's own condition overriding it.
    expect(rig.supervisor.health().state).toBe('draining');
    expect(stub.state()).toBe('ready');

    // No terminal exit: DD-10 stops replacement, it does not by itself end the supervisor.
    expect(rig.supervisor.terminalCondition()).toBeNull();

    await client.close();
    await teardown(rig);
  }, 120_000);

  /**
   * **H-1 — a transient replacement-start failure is not an exhausted bound.**
   *
   * The gate-2 adversarial audit found that `startReplacement` made exactly ONE attempt and
   * mapped *every* throw to `publishUnavailable('failure_bound_reached')`. §4.11.5 defines
   * that class as *"the supervisor exhausted its §4.10 replacement bound"* and reconciles it
   * by **saturating** the cross-generation window — so one ordinary crash followed by one
   * transient start failure wrote a durable record that was false about which condition
   * occurred, and refused every client in the realm for the 300 s cooldown. No attacker, on
   * the ordinary crash path.
   *
   * §4.10's row does sanction *stopping*; what it does not sanction is the *class*. The
   * marker exists to kill an invisible crash → exit → restart **loop**, and one crash plus
   * one failed start is not a loop.
   *
   * **What this arm establishes that the count assertions do not: recovery.** Pass 17's
   * mutation (`attempt <= 1`, restoring the immediate saturation) was caught by all three
   * arms in this group, not only this one — the two below it fail on their attempt counts,
   * which pass 17 added for exactly that reason. What is unique here is the *positive* half:
   * the supervisor keeps serving, health returns to `ready`, and a fresh client gets a
   * vector. A count can show that three attempts were made; only a failure followed by a
   * success shows that the retry produced a working model owner.
   *
   * Stated precisely because an earlier draft of this comment claimed the arms below could
   * not discriminate the mutation at all. That was true of the *pre-pass-17* arm, whose
   * assertions were membership-only (`toContain`), and the measurement falsified it for the
   * strengthened versions.
   */
  test.if(IS_WINDOWS)('a transient replacement-start failure retries within the bound and recovers', async () => {
    let ready = true;
    let starts = 0;
    let dispatches = 0;

    const stub: WorkerHost = {
      state: () => (ready ? 'ready' : 'starting'),
      generation: () => (ready ? 'f'.repeat(32) : null),
      executionProfile: () => (ready ? PROFILE : null),
      runtimeFacts: () => (ready ? { nativeInferenceBuild: { resolution: 'manifest_resolved' } } : null),
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      ensureStarted: async () => {
        starts += 1;
        // ONE transient failure, then success — the population H-1 is about: a `Bun.spawn`
        // that did not take, or a READY deadline missed because whatever pressure killed
        // generation N is still present for N+1.
        if (starts === 1) throw new Error('transient start failure');
        ready = true;
      },
      onUnexpectedDeath: () => { /* the custody-deadline route drives this arm */ },
      dispatch: async ({ texts }): Promise<WorkerDispatchOutcome> => {
        dispatches += 1;
        // The FIRST dispatch wedges, which is what fires the custody deadline and enters
        // §4.10's remedy. Later ones answer, so "the replacement worked" is observable as
        // service restored rather than as a second wedge feeding the same loop.
        if (dispatches === 1) return new Promise<WorkerDispatchOutcome>(() => { /* wedged */ });
        return {
          status: 'ok',
          generation: 'f'.repeat(32),
          vectors: texts.map(() => { const v = new Float32Array(768); v[0] = 1; return v; }),
        };
      },
      terminate: async () => { ready = false; return { terminated: true, deathVerified: true }; },
    };

    const rig = await makeRig('window-retry', {
      mode: 'echo', custodyDeadlineMs: 300, workerOverride: stub,
    });

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `r-${i}`);
    // This work is lost: the custody deadline fires on the wedged dispatch and §4.10's
    // remedy returns `worker_failed` to it. The arm is about what happens NEXT.
    await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    // Two attempts: one failed, one succeeded. Asserted as counts rather than membership,
    // because "the retry happened" is exactly a claim about how many.
    expect(await waitFor(() => starts >= 2)).toBe(true);
    expect(rig.supEvents.filter((e) => e === 'worker_replacement_started').length).toBe(2);
    expect(rig.supEvents.filter((e) => e === 'worker_start_failed').length).toBe(1);

    // **The three facts, each separately falsifiable.**
    // 1. The supervisor did not give up.
    expect(rig.supervisor.terminalCondition()).toBeNull();
    // 2. `failure_bound_reached` was never published, so no marker can carry it.
    expect(rig.supEvents).not.toContain('worker_unavailable');
    // 3. Service is restored rather than merely un-failed.
    expect(await waitFor(() => rig.supervisor.health().state === 'ready')).toBe(true);

    // A fresh client gets a vector from the replacement generation. "Clients not blocked"
    // as a request actually served, not as an absence of events.
    const second = makeClient(rig.dir, new AvailabilitySeam());
    const vectors = await second.embed({ kind: 'query', texts: ['after'], serviceClass: 'foreground' });
    expect(vectors[0]).not.toBeNull();

    await second.close();
    await client.close();
    await teardown(rig);
  }, 120_000);

  /**
   * **§4.10's give-up path — *"stops replacing, publishes the unavailable condition, and
   * exits."***
   *
   * The replacement fails on every attempt, so the bound is genuinely exhausted and
   * `failure_bound_reached` is the truthful class. §4.11.5's `reconcilePriorGeneration` keys
   * on exactly that class to saturate the failure window — an `idle` marker here would
   * classify a supervisor that gave up as a normal shutdown and let the next client elect
   * straight back into the same loop.
   *
   * Strengthened in pass 17 with the **counts**. Membership assertions (`toContain`) were
   * satisfied by the one-attempt implementation and by the bounded one alike; the number of
   * attempts is what makes this arm say the bound was reached rather than merely that a
   * failure occurred.
   */
  test.if(IS_WINDOWS)('replacement-start failures exhausting the bound reach failure_bound_reached', async () => {
    let ready = true;
    let starts = 0;

    const stub: WorkerHost = {
      state: () => (ready ? 'ready' : 'starting'),
      generation: () => (ready ? 'b'.repeat(32) : null),
      executionProfile: () => (ready ? PROFILE : null),
      runtimeFacts: () => (ready ? { nativeInferenceBuild: { resolution: 'manifest_resolved' } } : null),
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      // The message is deliberately NOT the host's bound text: pass 17 decides the class by
      // counting attempts, never by classifying the throw, because `WorkerHost` is an
      // interface and a stub's error carries no class. An arm whose stub had to say
      // "bound reached" would be asserting the old, fragile discrimination.
      ensureStarted: async () => { starts += 1; throw new Error('start failed'); },
      onUnexpectedDeath: () => { /* deadline route only */ },
      dispatch: () => new Promise<WorkerDispatchOutcome>(() => { /* wedged */ }),
      terminate: async () => { ready = false; return { terminated: true, deathVerified: true }; },
    };

    const rig = await makeRig('window-bound', {
      mode: 'echo', custodyDeadlineMs: 300, workerOverride: stub,
      replacementBound: WORKER_REPLACEMENT_BOUND,
    });

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `b-${i}`);
    await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    // The replacement was ATTEMPTED and failed — both facts, because the attempt is what
    // distinguishes this from DD-10's refusal to try.
    expect(rig.supEvents).toContain('worker_replacement_started');
    expect(await waitFor(() => rig.supEvents.includes('worker_unavailable'))).toBe(true);

    // Exactly the bound's worth of attempts, and every one of them recorded as the
    // short-of-the-bound diagnostic before the terminal class was published.
    expect(starts).toBe(WORKER_REPLACEMENT_BOUND);
    expect(rig.supEvents.filter((e) => e === 'worker_replacement_started').length)
      .toBe(WORKER_REPLACEMENT_BOUND);
    expect(rig.supEvents.filter((e) => e === 'worker_start_failed').length)
      .toBe(WORKER_REPLACEMENT_BOUND);
    // Published ONCE — `publishUnavailable` is first-wins, and the marker written from it
    // must not be able to carry a second, later class.
    expect(rig.supEvents.filter((e) => e === 'worker_unavailable').length).toBe(1);

    // The terminal condition, and the class §4.11.5's record must carry.
    expect(await waitFor(() => rig.supervisor.terminalCondition() !== null)).toBe(true);
    expect(rig.supervisor.terminalCondition()).toBe('failure_bound_reached');
    expect(rig.supervisor.health().state).toBe('draining');

    // `whenTerminal()` is the seam `runSupervisor` leaves its idle wait through; a condition
    // that set the field without resolving it would hang the supervisor until idle instead.
    let resolved = false;
    void rig.supervisor.whenTerminal().then(() => { resolved = true; });
    expect(await waitFor(() => resolved)).toBe(true);

    await client.close();
    await teardown(rig);
  }, 120_000);

  /**
   * **The chain the two arms above cannot reach: condition → durable record → cooldown.**
   *
   * Those arms end at `terminalCondition()`, which is an in-memory field. What H-1 actually
   * harmed is what a *later elector* reads, and that only exists once `runSupervisor`'s
   * teardown has written the marker. So this arm drives the **real composition root** with a
   * **real worker process** and then performs the next elector's own reconciliation on the
   * records left behind.
   *
   * The `dieonce` fixture is what makes a replacement-start loop reachable with a real
   * child: instance 1 reaches READY and exits on the arm's trigger; every later instance
   * holds without READY, so each replacement start fails on its deadline. A fixture that
   * simply never readied would fail the *eager* start instead, which exits
   * `EXIT_SUPERVISOR_START_REFUSED` and deliberately writes no marker at all — a different
   * path that would look superficially similar and prove nothing about this one.
   */
  test.if(IS_WINDOWS)('an exhausted bound is recorded durably and blocks the next election', async () => {
    const rig = makeRunRig('bound-record', {
      mode: 'dieonce',
      // Short, because three consecutive READY deadlines are this arm's duration.
      readyDeadlineMs: 1_000,
      replacementBound: WORKER_REPLACEMENT_BOUND,
      idleShutdownMs: 600_000,
    });

    expect(await awaitServing(rig)).toBe(true);

    // §4.11.5's write-ahead, which the election-lock holder performs before it spawns. This
    // rig stands in for that holder: the supervisor never writes `generations` (single-writer
    // rule), so `opened > closed` has to come from here or the reconciliation below has no
    // input to classify.
    writeGenerations(rig.dir, { ...initialGenerations(), generationsOpened: 1 });

    // Kill generation 1.
    writeFileSync(join(rig.dir, 'die.txt'), 'x');

    expect(await awaitUnavailable(rig, 60_000)).toBe(true);
    expect(rig.supEvents.filter((e) => e === 'worker_start_failed').length)
      .toBe(WORKER_REPLACEMENT_BOUND);
    expect(rig.supEvents.filter((e) => e === 'worker_unavailable').length).toBe(1);

    // The terminal condition ends the idle wait, so teardown runs without `stop()` — the
    // exit code is evidence the whole §4.9 sequence executed, not just that the loop ended.
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);

    // **The durable record — the only thing a later elector actually sees.**
    const exitRead = readSupervisorExit(rig.dir);
    expect(exitRead.status).toBe('ok');
    if (exitRead.status !== 'ok') throw new Error('unreachable');
    expect(exitRead.record.exitClass).toBe('failure_bound_reached');

    // ...and the consequence §4.11.5 assigns it, through the real reconciliation rather than
    // a restatement of it.
    const gens = readGenerations(rig.dir);
    expect(gens.status).toBe('ok');
    if (gens.status !== 'ok') throw new Error('unreachable');
    const now = Date.now();
    const boundConfig = {
      threshold: CROSS_GENERATION_FAILURE_THRESHOLD,
      windowMs: CROSS_GENERATION_FAILURE_WINDOW_MS,
      cooldownMs: CROSS_GENERATION_FAILURE_COOLDOWN_MS,
    };
    const reconciled = reconcilePriorGeneration(gens.record, exitRead, now, boundConfig);
    expect(reconciled.priorClass).toBe('failure_bound_reached');
    expect(reconciled.record.failureCount).toBe(CROSS_GENERATION_FAILURE_THRESHOLD);
    expect(electionBlock(reconciled.record, now, boundConfig)).toBe('cooldown_active');

    // The fixture really ran one READY generation and `bound` failed ones. Without this the
    // arm could be satisfied by a supervisor that never started anything after the crash.
    const startEvents = workerLog(rig.dir).filter((e) => e.event === 'started');
    expect(startEvents.length).toBe(1 + WORKER_REPLACEMENT_BOUND);

    // **Every failed start was unwound — the dependency the retry repair carries.**
    //
    // Retrying is only safe if each failed attempt leaves no live worker. Before pass 17 a
    // replacement made exactly one attempt, so a generation that never reached READY was the
    // supervisor's last act and the outer job collected it; the retry loop makes repeated
    // un-unwound attempts reachable, each holding a live child, an inner job and (in
    // production) a 137 MB model allocation until supervisor exit.
    //
    // This rig runs with `outerTree: null` — the documented test seam — so there is no outer
    // kill-on-close net here and a child that is not explicitly unwound simply survives.
    // That is what makes this assertion discriminating rather than incidentally true.
    const pids = startEvents.map((e) => e.pid as number);
    expect(pids.every((p) => typeof p === 'number' && p > 0)).toBe(true);
    for (const pid of pids) {
      expect(await waitDead(pid, 15_000), `fixture pid ${pid} must not survive its failed start`).toBe(true);
    }
  }, 180_000);
});

/* ========================================================================= */
/* H. §4.9 / §4.11.5 — the retiring supervisor's compare-and-remove, under    */
/*    the election lease (gate-2 finding M-1)                                 */
/* ========================================================================= */

/**
 * **What the CP says twice and the code did not do once.**
 *
 * §4.11.5: *"On ordinary teardown the retiring supervisor closes its endpoint, **acquires the
 * same election lock**, and removes the two files only if both still match its own pair; if
 * it cannot acquire the lock or the pair has changed, it leaves them untouched."* §4.9 repeats
 * it. `runSupervisor`'s teardown called `removeGenerationPairIfMatches` with no lock anywhere,
 * while `failure-record.ts` stated the assumption the caller was violating — *"the caller must
 * hold the election lock … this function assumes serialization it does not provide."*
 *
 * **Why the compare is not the property.** Matching both records stops a *stale* generation
 * deleting a successor's pair. It cannot stop an issuance landing between that function's
 * reads and its unlinks: the reads match, the successor rotates, the unlinks delete the
 * successor's live records — yielding either a torn pair (sticky `records_unusable`, needing a
 * destructive operator act) or a live model-owning successor no client can discover, whose
 * `no_supervisor` fast path then answers `dead` from the absent pair without consulting the
 * tree and elects a second model owner. The lease is what makes read-then-unlink one
 * indivisible act.
 *
 * **The injected lock, and why it is not a weaker instrument here.** Production wires the real
 * primitive — `makeRunRig`'s default is `createCustodyElectionLock(custody)`, and the
 * compile-time pin beside it keeps the two lock declarations one contract. These three arms
 * substitute a controlled lease because the property under test is an *interleaving*, and a
 * race cannot be constructed deterministically against a lease whose grant time belongs to the
 * OS. What the substitution cannot establish is that the real primitive grants and releases at
 * all; §9.1 item 13's two-process holder-crash arm remains the discriminating test of that.
 */
describe('CP-063 §4.9 / §4.11.5 — teardown compare-and-remove is serialized', () => {
  interface ControlledLock extends SupervisorElectionLock {
    /** How many times the retiring supervisor asked for the lease. */
    attempts(): number;
    /** How many leases it released — a lease taken and not released would wedge elections. */
    releases(): number;
    /** Hand over the lease, as a holder releasing it would. */
    grant(): void;
  }

  function makeControlledLock(): ControlledLock {
    let attempts = 0;
    let releases = 0;
    let granted = false;
    const waiting: Array<() => void> = [];
    return {
      attempts: () => attempts,
      releases: () => releases,
      grant: () => {
        granted = true;
        while (waiting.length > 0) waiting.shift()?.();
      },
      tryAcquire: async (_runtimeDirectory: string, timeoutMs: number) => {
        attempts += 1;
        if (granted) return { release: async () => { releases += 1; } };
        // Mirrors `createCustodyElectionLock`'s contract exactly: resolve `null` when the
        // bound elapses — an ordinary lost race, never an error.
        const acquired = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => { resolve(false); }, timeoutMs);
          waiting.push(() => { clearTimeout(timer); resolve(true); });
        });
        return acquired ? { release: async () => { releases += 1; } } : null;
      },
    };
  }

  /** The pair as it exists on disk right now, or `null` for either record being gone. */
  function readPair(dir: string): { token: string; endpoint: string } | null {
    const token = readToken(dir);
    const endpoint = readEndpoint(dir);
    if (token.status !== 'ok' || endpoint.status !== 'ok') return null;
    return { token: token.record.token, endpoint: endpoint.record.endpoint };
  }

  /**
   * **M1-a — the whole retirement is serialized behind the lease, and the ordering witness
   * INVERTED at Stage B.**
   *
   * Through Rev 46 this arm read the marker as proof that teardown was *past step 3* while
   * the pair proved step 4 had not run. That witness described the pre-Stage-B order, in
   * which the endpoint closed first and the lease was taken last — the order the adversarial
   * audit established as FINDING 1: between the endpoint closing and the pair being removed,
   * a client sees a present pair naming a dead pipe, classifies `endpoint_unreachable`,
   * enters DD-10 repair, finds `treeLiveness` **alive** (the retiring supervisor still holds
   * the outer-job handle), terminates a healthy tree and elects a successor beside it.
   *
   * The lease is now taken **first**, so the witness is the mirror image: while another holder
   * has the lease, **no** marker exists and the pair is intact — because nothing has happened
   * yet. That is a weaker signal on its own, so the arm no longer rests on it.
   *
   * **What carries this arm now is the third assertion: the supervisor is still SERVING.** A
   * real client gets a real vector while retirement is blocked on the lease. That observation
   * is only possible if the endpoint is still bound and the worker still resident — i.e. if
   * the endpoint-down/pair-present window does not exist. It is also the confusable-negative
   * discriminator: restore the pre-fix order and this embed returns null, because the endpoint
   * closed before the lease was ever requested.
   */
  test.if(IS_WINDOWS)('the endpoint stays open and serving while another actor holds the lease', async () => {
    const lock = makeControlledLock();
    const rig = makeRunRig('teardown-serialized', { mode: 'echo', electionLock: lock });
    expect(await awaitServing(rig)).toBe(true);

    const before = readPair(rig.dir);
    expect(before).not.toBeNull();

    // Begin retirement. It blocks on the lease this test is holding — BEFORE step 1.
    rig.stop();
    expect(await waitFor(() => lock.attempts() >= 1)).toBe(true);

    // Nothing has run yet, and that is the point: under lease-first, a contended lease stops
    // retirement at its very beginning rather than midway through it.
    expect(readSupervisorExit(rig.dir).status).not.toBe('ok');
    expect(readPair(rig.dir)).toEqual(before);

    // ---- THE DISCRIMINATING OBSERVATION ----
    // Still serving, with the retirement already begun and blocked. `client.ts` sends no text
    // unless health says `ready`, so a vector here cannot be explained by anything short of a
    // live endpoint and a resident worker. Under the pre-fix order this is null.
    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const serving = await client.embed({
      kind: 'query', texts: ['served while retiring'], serviceClass: 'foreground',
    });
    expect(serving.length).toBe(1);
    expect(serving[0], 'a supervisor blocked on the retirement lease must still serve').not.toBeNull();

    // Hand the lease over; only now may ANY of the teardown run.
    lock.grant();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
    expect(readPair(rig.dir)).toBeNull();

    // The marker is durable by the time the pair is gone — the marker-before-removal order is
    // unchanged, and is now asserted at the end rather than used as a mid-teardown probe.
    const exitRead = readSupervisorExit(rig.dir);
    expect(exitRead.status).toBe('ok');
    if (exitRead.status !== 'ok') throw new Error('unreachable');
    expect(exitRead.record.exitClass).toBe('idle');

    // Exactly one lease held and released. A lease held past teardown would wedge every later
    // election, so "it removed the pair" is not by itself a passing result. `attempts` is now
    // `>= 1` rather than exactly 1: the retirement loop may legitimately re-ask.
    expect(lock.attempts()).toBeGreaterThanOrEqual(1);
    expect(lock.releases()).toBe(1);
    expect(rig.supEvents).not.toContain('generation_pair_retained');
  }, 120_000);

  /**
   * **M1-b — the acquisition can fail, and what it means CHANGED at Stage B.**
   *
   * §4.11.5's *"if it cannot acquire the lock … it leaves them untouched"* was written about
   * the **removal**, where leaving the pair is harmless and exiting anyway is correct. It
   * cannot be carried across to the endpoint: with the lease taken first, exiting on a failed
   * acquisition would close the endpoint unleased, which is the precise act that recreates the
   * observable endpoint-down/pair-present window this ordering exists to remove. So the
   * supervisor no longer exits here — it **keeps serving** and asks again.
   *
   * The old arm asserted `EXIT_SUPERVISOR_CLEAN` and `generation_pair_retained`. Both are now
   * false of this branch, and neither was weakened to accommodate the change: the property
   * they established (*the pair is never removed unserialized*) still holds and is asserted
   * below, alongside the two facts that replace them — the supervisor is alive and serving,
   * and the branch is recorded as `retirement_deferred`.
   *
   * **The second half is an obligation, not a bonus.** Making the retry unbounded in rounds
   * means "it eventually retires" is a claim this file must carry, or the design has traded a
   * race for a hang. Granting the lease at the end establishes that the loop terminates — and
   * it is also required for hygiene, since `afterAll` awaits every rig's exit.
   */
  test.if(IS_WINDOWS)('a lease it cannot acquire defers retirement and keeps serving, then retires when granted', async () => {
    const lock = makeControlledLock();   // withheld until the end
    const rig = makeRunRig('teardown-lock-denied', {
      // One round ≈ 2 × 200 ms of lease waiting + a 100 ms floor. At production values a round
      // costs 20 s, which is why both seams exist.
      mode: 'echo', electionLock: lock,
      teardownLockWaitMs: 200, teardownLeaseAttempts: 2, retirementRetryMs: 100,
    });
    expect(await awaitServing(rig)).toBe(true);

    const before = readPair(rig.dir);
    expect(before).not.toBeNull();

    rig.stop();

    // The branch is RECORDED rather than silent. A deferral that emitted nothing would be
    // indistinguishable from a supervisor that simply had not reached teardown yet.
    expect(await waitFor(() => rig.supEvents.includes('retirement_deferred'))).toBe(true);

    // **It did not exit.** This is the assertion the old arm inverted.
    const exitedEarly = await Promise.race([
      rig.exit.then(() => true),
      sleep(400).then(() => false),
    ]);
    expect(exitedEarly, 'a supervisor that cannot take the lease must not exit').toBe(false);

    // Nothing was touched: no marker, pair byte-identical.
    expect(readSupervisorExit(rig.dir).status).not.toBe('ok');
    expect(readPair(rig.dir)).toEqual(before);

    // And it is genuinely still SERVING, not merely un-exited. "Keeps serving" is the whole
    // justification for not exiting, so it is asserted rather than assumed.
    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const serving = await client.embed({
      kind: 'query', texts: ['served while deferred'], serviceClass: 'foreground',
    });
    expect(serving.length).toBe(1);
    expect(serving[0], 'a deferred supervisor must still serve').not.toBeNull();

    // Two conditions, two records: this is a supervisor that did NOT retire, not one that
    // retired and left its pair behind.
    expect(rig.supEvents).not.toContain('generation_pair_retained');

    // ---- the loop TERMINATES ----
    lock.grant();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);
    expect(readPair(rig.dir)).toBeNull();
    expect(lock.releases()).toBe(1);
    // Several rounds of refusals preceded the grant, so this is the deferral loop's own
    // signature rather than a single lucky attempt.
    expect(lock.attempts()).toBeGreaterThan(1);
  }, 120_000);

  /**
   * **M1-c — a successor's pair is never deleted by the generation it replaced.**
   *
   * The §4.11.5 invariant, driven in the composition the CP names: the retiring supervisor
   * waits for the lease, and by the time it gets it the successor has issued a fresh pair, so
   * the compare finds a mismatch and it removes nothing.
   *
   * **Honest about what carries this arm.** The *compare* is what makes it pass; the *lease*
   * is what makes the dangerous interleaving unreachable in the first place, by ensuring no
   * other actor can be issuing while the retiring supervisor holds it. Deleting the
   * acquisition does not fail this arm — the removal would simply happen earlier, against the
   * supervisor's own still-matching pair. The interleaving that would fail (reads match →
   * successor rotates → unlinks fire) sits *inside* `removeGenerationPairIfMatches`, between
   * its reads and its unlinks, and is not reachable from this seam. M1-a is the arm that
   * discriminates the lease; this one states the invariant the lease exists to protect.
   */
  test.if(IS_WINDOWS)('a successor pair issued under the lease survives the retiring supervisor', async () => {
    const lock = makeControlledLock();
    const rig = makeRunRig('teardown-successor', { mode: 'echo', electionLock: lock });
    expect(await awaitServing(rig)).toBe(true);

    const own = readPair(rig.dir);
    expect(own).not.toBeNull();

    rig.stop();
    expect(await waitFor(() => lock.attempts() >= 1)).toBe(true);

    // The successor's issuance, performed while the lease is held — §4.11.5's normative
    // order, token then endpoint, both atomically replaced.
    const successorToken = generateToken();
    writeToken(rig.dir, successorToken);
    const successorEndpoint = freshEndpointName(rig.dir);
    writeEndpoint(rig.dir, successorEndpoint);
    const successor = readPair(rig.dir);
    expect(successor).not.toEqual(own);

    lock.grant();
    expect(await rig.exit).toBe(EXIT_SUPERVISOR_CLEAN);

    // Both records intact and still the SUCCESSOR's. Asserting the pair as a whole is what
    // catches a torn result: one file removed and one left is neither generation's pair, and
    // every client's paired read would classify it `records_unusable`.
    expect(readPair(rig.dir)).toEqual(successor);
    expect(readPair(rig.dir)).not.toBeNull();

    // It did acquire — so "nothing was removed" is the compare's verdict, not a lease it
    // never got.
    expect(rig.supEvents).not.toContain('generation_pair_retained');
    expect(lock.releases()).toBe(1);
  }, 120_000);
});

/* ========================================================================= */
/* G. §4.10's CRASH row — a death the supervisor did not cause                */
/* ========================================================================= */

/**
 * **The gap these arms close, stated as the property rather than as the code change.**
 *
 * §4.10 gives a crashed worker the same remedy as a wedged one: *"terminates the worker's
 * process tree by its own inner job … verifies every descendant dead, and, subject to the GPU
 * posture below, performs the gated start into a **fresh** inner job with a fresh
 * `workerGeneration`."* Through pass 12 the wedged row did all of that and the crash row did
 * none of it: the host marked the generation dead and a later dispatch's `ensureStarted`
 * quietly started a replacement.
 *
 * That deferral is not a slower version of the remedy — it is a different one, missing three
 * things the CP names, and each is asserted separately below:
 *
 * 1. **The inner job is never terminated or disposed**, so a grandchild outlives its parent
 *    unobserved. G1 reads the first generation's grandchild pid *before* the crash and
 *    asserts it dead afterwards, which is the only assertion here that could not be satisfied
 *    by a supervisor that merely restarted a worker.
 * 2. **Descendant death is never verified**, so DD-10's *"unverified death never licenses
 *    replacement"* is not evaluated at all. G4 drives an unverified death through the crash
 *    route and requires the refusal.
 * 3. **The bound is not consumed**, because only `terminate()` increments the host's
 *    replacement counter. A crash loop was therefore unbounded on this route.
 *
 * **`worker_crashed` versus `worker_custody_deadline` is the discriminator that makes these
 * arms mean something.** Both routes end in the same emissions — `worker_failed`,
 * `worker_replacement_started`, a second READY — so without the entry event an arm could not
 * distinguish "the crash route works" from "the deadline fired and did the work". Every arm
 * below asserts the deadline event is **absent**.
 */
describe('CP-063 §4.10 — a worker death the supervisor did not cause', () => {
  /**
   * **G1 — a real child exits 73 on its own.** No dispatch is in flight, the supervisor did
   * nothing to it, and the death arrives through `child.exited`.
   */
  test.if(IS_WINDOWS)('a solo worker exit is terminated, verified, and replaced', async () => {
    const rig = await makeRig('crash-solo', { mode: 'diesolo' });
    await rig.host.ensureStarted();

    const firstGeneration = rig.host.generation();
    expect(firstGeneration, 'the first generation must be ready before it can crash').not.toBeNull();

    // Read BEFORE the crash: the replacement writes its own `gc.json` over this one, so a pid
    // read afterwards would be the LIVE grandchild and the arm would assert the wrong process
    // is dead — an assertion that fails for a correct system.
    const startedFirst = workerLog(rig.dir).find((e) => e.event === 'started');
    expect(startedFirst, 'the fixture must have logged its pid').not.toBeUndefined();
    const workerPid = startedFirst === undefined ? null : (startedFirst.pid as number);
    const grandchildPid = await waitPid(rig.dir, 'gc.json');
    expect(grandchildPid, 'the fixture must have spawned a grandchild').not.toBeNull();
    if (grandchildPid === null || workerPid === null) throw new Error('unreachable');
    expect(await alive(grandchildPid)).toBe(true);

    // The crash.
    writeFileSync(join(rig.dir, 'die.txt'), 'now');

    expect(
      await waitFor(() => rig.supEvents.includes('worker_crashed')),
      `supervisor was never told: events=${rig.supEvents.join(',')}`,
    ).toBe(true);
    // NOT the deadline route. Nothing in this arm dispatches, so a deadline could not fire —
    // asserting it anyway is what makes the remedy attributable to the crash notification.
    expect(rig.supEvents).not.toContain('worker_custody_deadline');

    // (1) The tree was terminated by the inner job, and (2) death was VERIFIED.
    expect(await waitFor(() => rig.hostEvents.some((e) => e.event === 'worker_terminated'))).toBe(true);
    expect(rig.hostEvents.some((e) => e.event === 'worker_death_unverified')).toBe(false);

    // The load-bearing observation: the ORPHANED GRANDCHILD is dead. The worker exited by
    // itself, so its own death proves nothing about the remedy; the grandchild's death can
    // only come from terminating the inner job.
    expect(await waitDead(grandchildPid), 'the orphaned grandchild must die with the inner tree').toBe(true);
    expect(await waitDead(workerPid)).toBe(true);

    // (3) Replacement — eager, not deferred to a dispatch. Nothing has been requested.
    expect(await waitFor(() => rig.supEvents.includes('worker_replacement_started'))).toBe(true);
    expect(await waitFor(() => rig.host.state() === 'ready', 40_000)).toBe(true);
    const secondGeneration = rig.host.generation();
    expect(secondGeneration).not.toBeNull();
    expect(secondGeneration, 'a FRESH workerGeneration, not the resurrected one').not.toBe(firstGeneration);
    expect(rig.supervisor.health().state).toBe('ready');
    expect(rig.supEvents).not.toContain('worker_unavailable');

    // Two worker processes in the fixture's own log — the host's events and the worker's log
    // are independent instruments, and they must agree.
    expect(workerLog(rig.dir).filter((e) => e.event === 'started').length).toBe(2);

    // And the replacement actually SERVES. A supervisor that spawned a second process but
    // could not use it would satisfy everything above.
    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const vectors = await client.embed({ kind: 'document', texts: ['after the crash'], serviceClass: 'foreground' });
    expect(vectors.length).toBe(1);
    expect(vectors[0]).not.toBeNull();

    await client.close();
    await teardown(rig);
  }, 180_000);

  /**
   * **G2 — the same remedy for a death from OUTSIDE.** The arm kills the worker process
   * directly, which is the case §4.10's crash row is literally about and the one no fixture
   * cooperation can fake: the child gets no chance to log, flush, or close anything.
   */
  test.if(IS_WINDOWS)('an externally killed worker reaches the same remedy', async () => {
    const rig = await makeRig('crash-killed', { mode: 'echo' });
    await rig.host.ensureStarted();

    const firstGeneration = rig.host.generation();
    const started = workerLog(rig.dir).find((e) => e.event === 'started');
    expect(started, 'the fixture must have logged its pid').not.toBeUndefined();
    const workerPid = started === undefined ? null : (started.pid as number);
    const grandchildPid = await waitPid(rig.dir, 'gc.json');
    expect(grandchildPid).not.toBeNull();
    if (workerPid === null || grandchildPid === null) throw new Error('unreachable');

    process.kill(workerPid);

    expect(
      await waitFor(() => rig.supEvents.includes('worker_crashed')),
      `events=${rig.supEvents.join(',')} host=${rig.hostEvents.map((e) => e.event).join(',')}`,
    ).toBe(true);
    expect(rig.supEvents).not.toContain('worker_custody_deadline');
    expect(await waitDead(grandchildPid)).toBe(true);
    expect(await waitFor(() => rig.hostEvents.some((e) => e.event === 'worker_terminated'))).toBe(true);
    expect(await waitFor(() => rig.host.state() === 'ready', 40_000)).toBe(true);
    expect(rig.host.generation()).not.toBe(firstGeneration);

    await teardown(rig);
  }, 180_000);

  /**
   * **G3 — the CONTROL, and the arm the whole block depends on.**
   *
   * §4.9's idle exit ends the worker deliberately. If that reached §4.10's remedy, idle exit
   * would start a replacement — releasing the model allocation and immediately reacquiring
   * it, the precise inversion of what §4.9 exists to do.
   *
   * Driven through the **real composition root**, because that is where the ordering lives:
   * `runSupervisor` stops the supervisor, then the host, then writes the marker. A control
   * that called `host.stop()` by hand would test the flag and not the sequence.
   */
  test.if(IS_WINDOWS)('CONTROL — an accepted idle exit is not an unexpected death', async () => {
    const rig = makeRunRig('crash-control-idle', { mode: 'echo', idleShutdownMs: 1_500 });
    expect(await awaitServing(rig)).toBe(true);

    const started = workerLog(rig.dir).find((e) => e.event === 'started');
    const workerPid = started === undefined ? null : (started.pid as number);
    expect(workerPid).not.toBeNull();

    // The idle exit runs to completion on its own — the arm never calls `stop()`.
    const code = await rig.exit;
    expect(code, 'a clean idle exit').toBe(EXIT_SUPERVISOR_CLEAN);

    // The two facts that separate "accepted" from "unexpected".
    expect(rig.supEvents).not.toContain('worker_crashed');
    expect(rig.supEvents).not.toContain('worker_replacement_started');

    // And exactly ONE worker ever existed. An arm asserting only the absent events would be
    // satisfied by a replacement that started without emitting anything.
    expect(workerLog(rig.dir).filter((e) => e.event === 'started').length).toBe(1);
    if (workerPid !== null) expect(await waitDead(workerPid)).toBe(true);
  }, 120_000);

  /**
   * **G4 — the crash route passes through DD-10's gate, not around it.**
   *
   * The one variable is `deathVerified`. G1 and G2 both terminate successfully, so neither can
   * show that the *refusal* is evaluated on this route — a crash path that replaced
   * unconditionally would pass both. This arm fires the notification the host raises and
   * requires the supervisor to publish the condition and start **nothing**.
   *
   * It uses a stub rather than a real child deliberately: a real `terminateJob` on this host
   * succeeds, so an unverified death is not producible from the platform, and DD-10's branch
   * is only reachable by supplying the outcome. That is the same seam the deadline route's
   * DD-10 control uses.
   */
  test.if(IS_WINDOWS)('CONTROL — an unverified death on the crash route starts nothing', async () => {
    let ensureStartedCalls = 0;
    const captured: { fire: (() => void) | null } = { fire: null };

    const stub: WorkerHost = {
      state: () => 'ready',
      generation: () => 'c'.repeat(32),
      executionProfile: () => PROFILE,
      runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
      // CPU stub: §4.10's replacement gate returns at its first line, so these arms keep
      // asserting the ordinary bounded rule unchanged by the GPU posture work.
      executionProvider: () => 'cpu' as const,
      blockGpuProfile: () => { /* unreachable on a CPU stub */ },
      ensureStarted: async () => { ensureStartedCalls += 1; },
      // The host's notification, captured so the arm can raise it at a chosen instant.
      onUnexpectedDeath: (handler) => { captured.fire = handler; },
      dispatch: async () => ({ status: 'ok', generation: 'c'.repeat(32), vectors: [new Float32Array(768)] }),
      // An unverified death: `terminated` now reports the termination rather than the
      // attempt, so a DD-10 control that does not verify death reports `false` for both.
      terminate: async () => ({ terminated: false, deathVerified: false }),
    };

    const rig = await makeRig('crash-unverified', { mode: 'echo', workerOverride: stub });

    // Arrival calibration: the supervisor must actually have registered, or "nothing was
    // started" would be true for the trivial reason that nothing was ever notified.
    expect(captured.fire, 'the supervisor must register a handler at construction').not.toBeNull();
    captured.fire?.();

    expect(rig.supEvents).toContain('worker_crashed');
    expect(await waitFor(() => rig.supEvents.includes('worker_unavailable'))).toBe(true);
    expect(rig.supEvents).not.toContain('worker_replacement_started');

    await sleep(200);
    expect(ensureStartedCalls, 'DD-10: an unverified death never licenses a replacement').toBe(0);
    expect(rig.supervisor.health().state).toBe('draining');
    expect(stub.state()).toBe('ready');
    expect(rig.supervisor.terminalCondition()).toBeNull();

    await teardown(rig);
  }, 120_000);
});

/* ------------------------------------------------------------------------- */
/* Pass 16 — the host boundary's fail-closed paths (D-2, D-5)                 */
/* ------------------------------------------------------------------------- */

/**
 * §4.11.1a step 10 requires a nesting failure to kill the worker **by process handle, verify
 * death, record the failure, and leave no live process.** Until pass 16 `killChild` called
 * `child.kill()` inside a try/catch and returned — none of "verify", "no live process" was
 * established, and no arm drove the branch at all. The successful adoption path and its
 * ungated control were both proven; the fail-closed branch was not.
 *
 * This matters more here than on the other death routes. `generationState` is not installed
 * yet when adoption fails, so `host.stop()` has no generation to reap: if the kill silently
 * did nothing, the worker would survive until the supervisor process exited and its outer job
 * closed — *eventual* custody rather than the local death the step promises.
 */
describe('§4.11.1a step 10 - a nesting failure verifies the worker died (D-2)', () => {
  for (const stage of ['adoption', 'membership'] as const) test.if(IS_WINDOWS)(`an injected ${stage} failure leaves NO live worker process`, async () => {
    const { dir } = scaffoldScenario(`d2-${stage}-fail`, { mode: 'noready' });

    const identity = await custody.readProcessIdentity(process.pid);
    expect(identity.ok, 'this process must be identity-readable').toBe(true);
    if (!identity.ok) throw new Error('unreachable');

    // Captured INSIDE the injected failure, while the worker is still running. This is the
    // positive control that makes the post-condition attributable: without it, "the worker is
    // dead" is equally satisfied by a worker that never started, and the arm could not detect
    // a survivor — which is the one thing it exists to detect.
    let aliveAtAdoption: ProcessLiveness | null = null;
    let workerIdentity: ProcessIdentity | null = null;

    const failingAdoption: CustodyBackend = {
      ...custody,
      adoptWorkerGeneration: async (params) => {
        const id = await custody.readProcessIdentity(params.processId);
        if (id.ok) {
          workerIdentity = id.value;
          const alive = await custody.isProcessAlive(id.value);
          aliveAtAdoption = alive.ok ? alive.value : null;
        }
        // The readback failure §4.11.2 exists for, injected rather than provoked.
        return stage === 'adoption'
          ? { ok: false, failure: { reason: 'custody_limit_readback_failed' } }
          : custody.adoptWorkerGeneration(params);
      },
      containsProcess: async (tree, subject) => stage === 'membership'
        ? { ok: true, value: false } : custody.containsProcess(tree, subject),
    };

    const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
    const host = new BrokerWorkerHost(
      {
        workerEntry: join(dir, 'worker.mjs'),
        interpreterProof: INTERPRETER_PROOF,
        workingDirectory: join(dir, 'run'),
        cacheRoot: join(dir, 'cache'),
        // B1: the requested binding. A `worker.mjs` fixture loads no model; CPU is honest.
        executionProvider: 'cpu',
        environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
        readyDeadlineMs: 30_000,
        nestingFailureKillGraceMs: 5_000,
      },
      {
        custody: failingAdoption,
        outerTree: null,
        supervisorIdentity: identity.value,
        nowMs: () => Date.now(),
        diagnostic: (event, detail) => { events.push({ event, detail }); },
      },
    );

    await expect(host.ensureStarted()).rejects.toThrow(stage === 'adoption' ? /adoption failed/ : /nesting assertion failed/);

    // POSITIVE CONTROL first. Snapshotted through explicitly-typed locals because both are
    // written inside a callback, and TypeScript's control-flow analysis narrows them to
    // `null` at the read — which would make the assertions below unwritable rather than
    // wrong.
    const identitySnapshot: ProcessIdentity | null = workerIdentity;
    // Compared as a boolean expression rather than `expect(x).toBe(true)`: both are written
    // inside a callback, so TypeScript's control-flow analysis narrows them to `null` at the
    // read and an explicit annotation does not survive `const` initializer narrowing.
    expect(aliveAtAdoption === 'alive', 'the worker must have been running when adoption failed').toBe(true);
    expect(identitySnapshot, 'the worker identity must have been captured').not.toBeNull();

    // The cause is recorded...
    expect(events.map((e) => e.event)).toContain('nesting_failure');
    const names = events.map(value => value.event);
    if (stage === 'membership') {
      expect(names.indexOf('worker_adopted')).toBeGreaterThan(names.indexOf('worker_spawned'));
      expect(names.indexOf('nesting_failure')).toBeGreaterThan(names.indexOf('worker_adopted'));
      expect(names).not.toContain('worker_released');
    } else expect(names).not.toContain('worker_adopted');

    // ...and the kill reached a VERDICT rather than being merely issued. Three-valued by
    // design, so this asserts the verified value specifically — an `unverified` verdict here
    // would be an honest report of a real failure, and must not read as a pass.
    const verdicts = events.filter((e) => e.event === 'worker_terminated' || e.event === 'worker_death_unverified');
    expect(verdicts.length, 'the kill must reach a verdict, not return silently').toBeGreaterThanOrEqual(1);
    expect(verdicts[0]!.event, `verdict detail: ${verdicts[0]!.detail ?? ''}`).toBe('worker_terminated');

    // And independently of the host's own report, ask the OS through the identity captured
    // while the process was alive. The identity carries the creation time, so a recycled PID
    // cannot make a dead worker look alive or a live one look dead (§4.11.2).
    const stillAlive = await custody.isProcessAlive(identitySnapshot!);
    expect(stillAlive.ok, `liveness must be readable: ${stillAlive.ok ? '' : stillAlive.failure.reason}`).toBe(true);
    // **`toBe('dead')`, not `not.toBe('alive')`.** Three-valued since BF-1, and the weak form
    // would be satisfied by `unanswerable` — which is precisely the reading that must never
    // stand in for a verified death on this path.
    expect(stillAlive.ok && stillAlive.value, 'no worker may survive a nesting failure').toBe('dead');
  }, 120_000);

  /**
   * **BF-1 — the same path, against a live process this account may not open.**
   *
   * The arm above is this one's positive control: with an ordinary, openable worker identity
   * `killChild` reaches `worker_terminated`, so a `worker_death_unverified` here is
   * attributable to the identity's readability and not to the path failing generally.
   *
   * `isProcessAlive` used to answer a boolean built on "could not open ⇒ not alive", so
   * `ERROR_ACCESS_DENIED` — a **running** process — arrived at line 633 as `false` and was
   * emitted as *"nesting failure: … verified dead"*. The prose directly above `killChild`
   * already promised the opposite (*"Three-valued on purpose … verified dead, still alive, or
   * unverifiable. Collapsing the third into the first would let an unobserved death read as an
   * observed one"*), which is exactly how it survived six audit rounds: the property was
   * asserted in a comment and defeated in the instrument beneath it.
   *
   * **What this arm establishes, stated exactly.** It establishes that the host does not
   * RECORD a verified death for a process whose liveness was never read. It does **not**
   * establish that a replacement is withheld: `WorkerHostDiagnostic` is a sink, and the
   * supervisor does not branch on it — today's replacement gate is `custody.terminate()`'s
   * `deathVerified` (BF-9's surface), not this verdict. The false record is what matters
   * anyway, because §4.11.3's monitor and B2's harness both consume this primitive to decide
   * whether a tree may be destroyed and a successor elected, and both are Stage-B work now
   * being built on it.
   *
   * **Reachability in production, since a same-user child is normally openable.** The
   * identity is captured eagerly at spawn and outlives the process; the two live cases are a
   * PID recycled into a process this token may not open, and a host whose policy (protection,
   * an endpoint agent) denies `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`. Neither is
   * common; both are silent, and both resolve to "verified dead" under the old mapping.
   *
   * A mutation restoring the two-valued mapping flips the two assertions below.
   */
  test.if(IS_WINDOWS)('a nesting failure against an UNREADABLE identity records no verified death', async () => {
    const { dir } = scaffoldScenario('bf1-unreadable-identity', { mode: 'noready' });

    const identity = await custody.readProcessIdentity(process.pid);
    expect(identity.ok, 'this process must be identity-readable').toBe(true);
    if (!identity.ok) throw new Error('unreachable');

    // `System`: always present, never openable by an ordinary token. Synthetic because
    // `readProcessIdentity` CANNOT mint an identity for it — it needs `GetProcessTimes`
    // through `OpenProcess`, which is the very call that is refused. `isProcessAlive` reads
    // only the PID, so this reaches the real `OpenProcess(4)` on the real process.
    const unreadableIdentity = fakeIdentity(4);

    const unreadableAdoption: CustodyBackend = {
      ...custody,
      // The host captures the worker identity here (worker-host.ts §8). Redirecting it is
      // what puts a live-but-unopenable process in front of the real liveness primitive;
      // everything else — the spawn, the kill, the grace — stays real.
      readProcessIdentity: async () => ({ ok: true, value: unreadableIdentity }),
      adoptWorkerGeneration: async () => ({ ok: false, failure: { reason: 'custody_limit_readback_failed' } }),
    };

    const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
    const host = new BrokerWorkerHost(
      {
        workerEntry: join(dir, 'worker.mjs'),
        interpreterProof: INTERPRETER_PROOF,
        workingDirectory: join(dir, 'run'),
        cacheRoot: join(dir, 'cache'),
        // B1: the requested binding. A `worker.mjs` fixture loads no model; CPU is honest.
        executionProvider: 'cpu',
        environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
        readyDeadlineMs: 30_000,
        nestingFailureKillGraceMs: 5_000,
      },
      {
        custody: unreadableAdoption,
        outerTree: null,
        supervisorIdentity: identity.value,
        nowMs: () => Date.now(),
        diagnostic: (event, detail) => { events.push({ event, detail }); },
      },
    );

    await expect(host.ensureStarted()).rejects.toThrow(/adoption failed/);

    // CALIBRATION of the arm's own premise: the primitive must actually find PID 4
    // unanswerable in THIS environment. An elevated or otherwise unusual token could open it,
    // and then the arm below would pass or fail for a reason that has nothing to do with the
    // mapping under test.
    const reading = await custody.isProcessAlive(unreadableIdentity);
    expect(reading.ok && reading.value, 'PID 4 must be unopenable for this arm to discriminate').toBe('unanswerable');

    // The verdict must be reached — silence is not a pass...
    const verdicts = events.filter((e) => e.event === 'worker_terminated' || e.event === 'worker_death_unverified');
    expect(verdicts.length, 'the kill must reach a verdict, not return silently').toBeGreaterThanOrEqual(1);

    // ...and it must be the honest one. `toBe('worker_death_unverified')`, not
    // `not.toBe('worker_terminated')`: the weak form would be satisfied by the verdict never
    // being reached at all, which the length assertion above only partly closes.
    expect(
      verdicts[0]!.event,
      `verdict detail: ${verdicts[0]!.detail ?? ''}`,
    ).toBe('worker_death_unverified');
    expect(events.map((e) => e.event), 'no verified death may be recorded for an unread process')
      .not.toContain('worker_terminated');
  }, 120_000);
});

/**
 * `onWorkerGone` is the only code that resolves and clears `BrokerWorkerHost.waiters`, and it
 * returns immediately on `generation.dead`. `terminate()` used to set that flag *before*
 * calling it, so an explicit termination settled nothing: every in-flight waiter's promise
 * stayed pending and its map entry stayed live for the life of the host.
 *
 * No client-facing arm could see it — the supervisor fails its own queue parents
 * independently — which is why it survived a mutation-checked pass. This one observes the
 * host's own dispatch promise, which is the only place the residue is visible.
 */
describe('§4.10 - terminate() settles outstanding host waiters (D-5)', () => {
  test.if(IS_WINDOWS)('an in-flight dispatch settles when the worker tree is terminated', async () => {
    const rig = await makeRig('d5-waiter-drain', { mode: 'wedge' });

    let settled: WorkerDispatchOutcome | null = null;
    const inFlight = rig.host
      .dispatch({ texts: ['x'], kind: 'document' })
      .then((o) => { settled = o; return o; });

    // POSITIVE CONTROL: the fixture really is wedged. If the dispatch settled on its own, the
    // drain below would be satisfied by an outcome `terminate()` had nothing to do with.
    await new Promise((r) => { setTimeout(r, 500); });
    expect(settled, 'the wedge fixture must not answer, or this arm proves nothing').toBeNull();

    await rig.host.terminate();

    const outcome = await Promise.race([
      inFlight,
      new Promise<'HUNG'>((r) => { const t = setTimeout(() => { r('HUNG'); }, 5_000); (t as unknown as { unref?: () => void }).unref?.(); }),
    ]);
    expect(outcome, 'terminate() must settle every outstanding waiter').not.toBe('HUNG');
    expect((outcome as WorkerDispatchOutcome).status).toBe('worker_failed');

    await teardown(rig);
  }, 120_000);
});

/**
 * **§4.6's generation echo, actually revalidated (D-4).**
 *
 * The worker stamps every response — successes and failures alike — with the generation it
 * was released under. Until pass 16 the host parsed that header and never compared the echo
 * to the generation it belongs to, while the supervisor separately stamped the outward
 * response with `worker.generation()` **at send time**. A response bearing another
 * generation's id was therefore accepted *and relabelled as current* — the exact inverse of
 * what the echo exists to do.
 *
 * ## What this arm can and cannot reach, stated rather than implied
 *
 * There are two independent rejections in `onWorkerFrame`, and they are not interchangeable:
 *
 * 1. **Source scoping** (`source !== generation`) covers a frame arriving on a *superseded
 *    generation's channel*. It is the only protection READY has, because **the READY frame
 *    carries no generation at all** — its key set is pinned to exactly
 *    `['canonicalProfile','executionProfile','runtimeFacts','status']` (`worker-host.ts:149`),
 *    so the audit's *"validate its generation"* is not satisfiable for READY as written, and
 *    is recorded for the CP rather than faked here. Driving this path needs a live channel
 *    from a generation that has already been replaced, which the real fixture cannot produce:
 *    replacement terminates the inner job and closes the channel. **DRIVEN at pass 16C**, by
 *    the fake-child rig below — the one place in this file where a real process would defeat
 *    the arm rather than strengthen it.
 * 2. **Echo revalidation** (`workerGeneration !== generation.id`) covers a worker that echoes
 *    something it was not given. That is what this arm drives, through the real process, the
 *    real stdout pump and the real `FramedChannel` — not a fake child.
 *
 * The fixture changes exactly one field. Same request id, same vectors, same frame shape, a
 * well-formed 32-hex generation that is simply not this one.
 */
describe('§4.6 - a response echoing another generation is rejected (D-4)', () => {
  test.if(IS_WINDOWS)('a wrong-generation echo is refused and delivers no vector', async () => {
    const rig = await makeRig('d4-wrong-generation', { mode: 'wronggen' });

    // `makeRig` composes `Supervisor` + host by hand and does NOT eagerly start the worker —
    // that is `runSupervisor`'s job (§4.8 step 5). So the generation does not exist until the
    // first dispatch, and it is read from the FIXTURE's own `released` record afterwards
    // rather than from the host: the host's view is what this arm is testing, and after the
    // rejection `onWorkerGone` clears it anyway.
    const outcome = await rig.host.dispatch({ texts: ['x'], kind: 'document' });

    const log = workerLog(rig.dir);
    const released = log.find((e) => e.event === 'released');
    expect(released, 'the fixture must have been released with a generation').toBeDefined();
    const live = String(released?.generation ?? '');
    expect(live, 'the released generation must be the pinned 32-hex shape').toMatch(/^[0-9a-f]{32}$/u);

    // ARRIVAL CALIBRATION, taken from the HOST's own record rather than the fixture's log.
    //
    // **The instrument this replaces asserted an ordering the fixture's source inverts.** It
    // read `worker.jsonl` for a `responded` line the instant `dispatch()` resolved. But the
    // fixture writes the response FRAME first and appends its log line after
    // (`FIXTURE_WORKER_SOURCE`: `out(encodeResponseFrame(...))` then
    // `ev({ event: 'responded' })`), so the parent can parse the frame, reject the echo and
    // settle the dispatch before that append happens. In isolation the parent's work happens
    // to be slower and the read succeeded 5/5; under CPU contention the scheduling flips and
    // it read `Received: 0`. Passing was luck, not correctness — F-4, discriminated by
    // 5x isolation (0 failures) against 3x a loaded partial suite (1 failure, this arm, with
    // the CONTROL below passing in the same run).
    //
    // The replacement is the host's `stale_frame_rejected` diagnostic. It is CAUSALLY
    // UPSTREAM of the outcome already awaited above — the host emits it while rejecting the
    // frame, on the path that produces `worker_failed` — so it cannot lag the thing it
    // calibrates, at any load. And it is strictly more informative: a host that received no
    // frame cannot emit it at all, and its detail carries BOTH sides of the comparison, which
    // is what makes "no vector was delivered" attributable to the echo rather than to a
    // worker that never answered.
    const stale = rig.hostEvents.filter((e) => e.event === 'stale_frame_rejected');
    expect(stale.length, 'a frame must have ARRIVED and been rejected for its echo').toBe(1);
    expect(stale[0]!.detail).toContain(`echo=${'b'.repeat(32)}`);
    expect(stale[0]!.detail).toContain(`current=${live}`);
    // The two sides really are different, so the comparison under test is a live one.
    expect(live).not.toBe('b'.repeat(32));

    // **The fixture-side `responded` read is deliberately GONE, and it is unreachable rather
    // than merely slow.** A bounded 10,000 ms wait for it was tried first and measured: it
    // timed out under the same load, at 10,184 ms, with the host assertions above already
    // green. The cause is in `worker-host.ts` — the echo mismatch emits the diagnostic and
    // then calls `onWorkerGone(...)`, which tears the worker down — while the fixture writes
    // the response FRAME at `out(...)` and appends its `responded` line four statements
    // later. The host can therefore reject, terminate, and settle the dispatch inside the
    // fixture's own gap, and no wait can recover a line a killed process will never write.
    // In isolation the fixture happened to win that race 5/5; that was luck.
    //
    // **Where the far-side agreement lives instead.** The residual this read was meant to
    // retire — a host agreeing with its own mis-parse — is retired by the CONTROL below,
    // which runs the SAME fixture with only the echoed field changed, is NOT terminated, and
    // therefore reads the fixture's own log safely. Two arms, one variable.

    // And the consequence: no vector reaches the caller. A relabelling host would have
    // returned `ok` here with 768 perfectly good floats from a worker it could not identify.
    expect(outcome.status).not.toBe('ok');
    expect(outcome.status).toBe('worker_failed');

    await teardown(rig);
  }, 120_000);

  test.if(IS_WINDOWS)('CONTROL — the same fixture echoing correctly is accepted, and the outcome carries the PRODUCING generation', async () => {
    // Two things at once, and both are needed. The confusable negative: an identical fixture
    // differing only in the echoed field must succeed, or the arm above would be satisfied by
    // any dispatch failure. And the relabelling half of D-4: `WorkerDispatchOutcome` now
    // carries the generation that PRODUCED the result, rather than the supervisor stamping
    // whatever is current at send time.
    const rig = await makeRig('d4-right-generation', { mode: 'echo' });

    const outcome = await rig.host.dispatch({ texts: ['x'], kind: 'document' });

    const released = workerLog(rig.dir).find((e) => e.event === 'released');
    expect(released, 'the fixture must have been released with a generation').toBeDefined();
    const live = String(released?.generation ?? '');
    expect(live).toMatch(/^[0-9a-f]{32}$/u);

    expect(rig.hostEvents.filter((e) => e.event === 'stale_frame_rejected').length).toBe(0);
    expect(outcome.status).toBe('ok');
    // Not `toBeTruthy()`, and deliberately compared against the generation the WORKER records
    // being released under rather than against host state: D-4's claim is that the outcome
    // carries the generation that PRODUCED it, and sourcing the expectation from the other
    // side of the channel is what makes that a real comparison rather than the host agreeing
    // with itself.
    expect(outcome.generation).toBe(live);

    await teardown(rig);
  }, 120_000);
});

/* ========================================================================= */
/* D-4's SOURCE-SCOPING half — a fake child, because a real one cannot        */
/* ========================================================================= */

/**
 * **The rejection a real process cannot reach, and why faking the child is the faithful
 * instrument here rather than the convenient one.**
 *
 * `onWorkerFrame` has two independent rejections (see the D-4 block above). The *echo*
 * rejection is driven through a real worker. The *source-scoping* rejection —
 * `source !== generation` — needs a frame arriving on a **superseded generation's still-open
 * channel**, and the real fixture cannot produce one: replacement terminates the inner job and
 * the channel closes with it. Every real-process route to this branch destroys its own
 * precondition.
 *
 * So the child is faked and **nothing else is**. The host is the real `BrokerWorkerHost`, the
 * channel is the real `FramedChannel` over a real `ReadableStream`, the frames are built by
 * the real `protocol.ts`/`framing.ts` encoders, and the generation ids are read back from the
 * real `go` frames the host writes. What the fake supplies is exactly one thing production
 * cannot be made to supply: a superseded generation whose channel is still open.
 *
 * ## Why this branch matters more than its size suggests
 *
 * It is **the only protection READY has.** The READY frame carries no generation at all — its
 * key set is pinned to exactly `['canonicalProfile','executionProfile','runtimeFacts','status']`
 * (`worker-host.ts:149`) — so the echo comparison below it cannot see a stale READY. Drop the
 * source check and a dead generation's late READY overwrites the **live** generation's
 * `profile`, `canonicalProfile` and `runtimeFacts`, which are what the supervisor advertises
 * and what every subsequent dispatch carries. Silent, and correct-looking.
 *
 * ## The two rejections are NOT interchangeable, and arm 2 is what shows it
 *
 * Drop the source check and a stale *response* still gets rejected — by the echo comparison —
 * but it reaches `onWorkerGone` on the way, **tearing down the live generation because a dead
 * worker spoke late.** Same diagnostic name, opposite consequence. So these arms assert the
 * *consequence* (the live generation survives and answers) and not merely the event, or a
 * mutation that moved the rejection one clause down would pass them.
 */

/** The stale generation's model name — chosen to be impossible, so it cannot arrive by luck. */
const STALE_MODEL = 'STALE-MODEL-FROM-A-SUPERSEDED-GENERATION';
/** The fake supervisor's pid, distinct from every fake child's, so membership is decidable. */
const FAKE_SUPERVISOR_PID = 40_000;

/**
 * A worker child under the arm's direct control: no process, no OS facility, no timing luck.
 *
 * `written` accumulates what the host sends, so the arm can read the `go` frame and learn the
 * generation id the same way a real worker does — from the other side of the channel, never
 * by asking the host what it thinks it did.
 */
class FakeChild {
  readonly written: Uint8Array[] = [];
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  exitCode: number | null = null;
  kills = 0;

  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private settle: ((code: number) => void) | null = null;

  readonly stdin = {
    write: (chunk: Uint8Array): number => { this.written.push(chunk.slice()); return chunk.byteLength; },
    flush: (): number => 0,
    end: (): void => { /* the arm decides when `exited` settles */ },
  };

  constructor(readonly pid: number) {
    this.stdout = new ReadableStream<Uint8Array>({ start: (c) => { this.controller = c; } });
    this.stderr = new ReadableStream<Uint8Array>({ start: (c) => { c.close(); } });
    this.exited = new Promise<number>((resolve) => { this.settle = resolve; });
  }

  /** Deliver bytes as if the worker had written them to stdout. */
  emit(bytes: Uint8Array): void {
    if (this.controller === null) throw new Error('fake child stdout never started');
    this.controller.enqueue(bytes);
  }

  /** Settle `exited`. Teardown only — no arm depends on a fake child dying. */
  finish(code: number): void {
    this.exitCode = code;
    this.settle?.(code);
    this.settle = null;
  }

  kill(): void { this.kills += 1; }
}

/**
 * A `CustodyBackend` whose unused methods THROW rather than return a plausible value.
 *
 * Same discipline as pass 15's `refusingLiveness()`: a throwing stub states that the path
 * cannot reach the dependency, which is a stronger claim than a call count and a much stronger
 * one than a stub that quietly returns `ok`. `isProcessAlive` in particular is reached only by
 * `killChild` on a nesting failure — these arms have none, and if that ever changes the throw
 * says so immediately instead of letting a fake liveness answer stand in for a real one.
 */
function refuse(method: string): never {
  throw new Error(`stub CustodyBackend: ${method} must not be reached by this arm`);
}

/** Synthetic, brand-cast identities. The brand is a symbol, so the cast is the only route. */
function fakeIdentity(processId: number): ProcessIdentity {
  return { resourceKind: 'process-identity', processId, startToken: `start-${processId}` } as unknown as ProcessIdentity;
}

function stubCustodyBackend(): CustodyBackend {
  return {
    readProcessIdentity: async (processId: number) => ({ ok: true, value: fakeIdentity(processId) }),
    adoptWorkerGeneration: async ({ processId }: { processId: number }) => ({
      ok: true,
      value: {
        worker: fakeIdentity(processId),
        ownership: { killOnOwnerRelease: 'verified' },
        // The verified-death witness, not `undefined`. This object is cast at the boundary,
        // so nothing would have flagged a stale shape here; a stub that cannot produce the
        // witness the real backend produces is a stub that stops testing the real contract.
        terminate: async () => ({ ok: true, value: { death: 'verified', elapsedMs: 0 } }),
        dispose: async () => { /* the fake child's streams outlive it deliberately */ },
      },
    }),
    // The worker is in its inner job; the supervisor is not. Both predicates are live, so a
    // membership check that stopped discriminating would fail the start rather than pass it.
    containsProcess: async (_tree: unknown, proc: ProcessIdentity) => ({
      ok: true,
      value: (proc as unknown as { processId: number }).processId !== FAKE_SUPERVISOR_PID,
    }),
    probeSupport: () => refuse('probeSupport'),
    spawnCustodiedSupervisor: () => refuse('spawnCustodiedSupervisor'),
    deriveTreeAddress: () => refuse('deriveTreeAddress'),
    openTreeByAddress: () => refuse('openTreeByAddress'),
    serializeIdentity: () => refuse('serializeIdentity'),
    isProcessAlive: () => refuse('isProcessAlive'),
    verifyRecordedIdentity: () => refuse('verifyRecordedIdentity'),
    acquireElectionLease: () => refuse('acquireElectionLease'),
    // One cast, at the boundary, rather than a dozen inside: the stub is structurally faithful
    // for the three methods this path uses and deliberately hostile for the eight it does not.
  } as unknown as CustodyBackend;
}

interface FakeRig {
  readonly dir: string;
  readonly host: BrokerWorkerHost;
  readonly children: FakeChild[];
  readonly events: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
}

const fakeRigs: FakeRig[] = [];

function makeFakeRig(name: string): FakeRig {
  // A real scenario directory: `buildBrokerLaunchSpec` requires an existing absolute
  // `workerEntry` and a verified working directory even though no process is ever created.
  const { dir } = scaffoldScenario(name, { mode: 'echo' });
  const children: FakeChild[] = [];
  const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  let nextPid = FAKE_SUPERVISOR_PID + 1;

  const host = new BrokerWorkerHost(
    {
      workerEntry: join(dir, 'worker.mjs'),
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: join(dir, 'run'),
      cacheRoot: join(dir, 'cache'),
      // B1: the requested binding. Nothing is spawned here, so this reaches no argv — it is
      // still stated rather than defaulted, because the READY cross-check reads it.
      executionProvider: 'cpu',
      readyDeadlineMs: 15_000,
      // No `environment` override: the production allowlist path runs and is inert here,
      // because nothing is spawned. Convention 1 governs real children; this is not one.
    },
    {
      custody: stubCustodyBackend(),
      outerTree: null,
      supervisorIdentity: fakeIdentity(FAKE_SUPERVISOR_PID),
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { events.push({ event, detail }); },
      spawn: () => {
        const child = new FakeChild(nextPid);
        nextPid += 1;
        children.push(child);
        return child as unknown as SpawnedChild;
      },
    },
  );

  const rig: FakeRig = { dir, host, children, events };
  fakeRigs.push(rig);
  return rig;
}

/** Every supervisor→worker frame the host has written to this child, decoded by the real reader. */
function requestFramesTo(child: FakeChild): DecodedFrame[] {
  const reader = new FrameReader('request');
  for (const chunk of child.written) reader.push(chunk);
  const out: DecodedFrame[] = [];
  for (;;) {
    const frame = reader.next();
    if (frame === null) break;
    out.push(frame);
  }
  return out;
}

function readyFrame(canonical: string, profile: ComparedCore): Uint8Array {
  return encodeResponseFrame(JSON.stringify({
    status: 'ready',
    executionProfile: profile,
    canonicalProfile: canonical,
    runtimeFacts: {
      nativeInferenceBuild: { resolution: 'manifest_resolved' },
      // B1: strictly validated by the host as a positive integer. A literal is correct here
      // — this helper builds frames for in-process arms with no child to read an environment
      // from, and no arm compares this value against a parent's.
      hostLogicalProcessors: 8,
    },
  }));
}

function successFrame(requestId: string, generation: string): Uint8Array {
  const vector = new Float32Array(768);
  vector[0] = 1; // a genuine unit vector — §4.6's L2 contract is live on the accept path
  return encodeResponseFrame(encodeSuccessHeader(requestId, generation, 1), encodeVectorPayload([vector]));
}

/** Start one generation and bring it to READY, returning its child and its REAL id. */
async function startReadyGeneration(
  rig: FakeRig,
  canonical: string,
  profile: ComparedCore,
): Promise<{ child: FakeChild; generation: string }> {
  const index = rig.children.length;
  const started = rig.host.ensureStarted();

  const appeared = await waitFor(() => rig.children.length > index);
  expect(appeared, 'the host must have spawned a child').toBe(true);
  const child = rig.children[index]!;

  const released = await waitFor(() => requestFramesTo(child).length >= 1);
  expect(released, 'the host must have written a `go` frame to this child').toBe(true);
  const release = parseWorkerRelease(requestFramesTo(child)[0]!.json);
  expect(release.ok, 'the first frame must be a well-formed `go`').toBe(true);
  if (!release.ok) throw new Error('unreachable');

  child.emit(readyFrame(canonical, profile));
  await started;
  return { child, generation: release.value.workerGeneration };
}

/** The request id the live child actually received, read from its own inbound frames. */
async function awaitDispatchedRequestId(child: FakeChild, frameIndex: number): Promise<string> {
  const arrived = await waitFor(() => requestFramesTo(child).length > frameIndex);
  expect(arrived, 'the dispatch must reach the live child').toBe(true);
  const parsed = parseEmbeddingRequestBytes(requestFramesTo(child)[frameIndex]!.jsonBytes);
  expect(parsed.ok, 'the live child must receive a parseable request').toBe(true);
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.value.requestId;
}

function staleRejections(rig: FakeRig): Array<{ event: WorkerHostDiagnostic; detail?: string }> {
  return rig.events.filter((e) => e.event === 'stale_frame_rejected');
}

async function teardownFake(rig: FakeRig): Promise<void> {
  for (const child of rig.children) child.finish(0);
  try { await rig.host.stop(); } catch { /* already stopped */ }
}

describe('CP-063 §4.6 — a frame from a SUPERSEDED generation is rejected by source (D-4)', () => {
  test.if(IS_WINDOWS)('a stale READY cannot re-profile the live generation', async () => {
    const rig = makeFakeRig('d4-stale-ready');

    const a = await startReadyGeneration(rig, 'CANON-A', PROFILE);
    await rig.host.terminate();
    const b = await startReadyGeneration(rig, 'CANON-B', PROFILE);

    // The two generations really are distinct, and both are the pinned shape — otherwise
    // "rejected because superseded" would be unfalsifiable.
    expect(a.generation).toMatch(/^[0-9a-f]{32}$/u);
    expect(b.generation).toMatch(/^[0-9a-f]{32}$/u);
    expect(a.generation).not.toBe(b.generation);

    const rejectionsBefore = staleRejections(rig).length;
    const readiesBefore = rig.events.filter((e) => e.event === 'worker_ready').length;

    // The superseded generation reports READY again, advertising a profile that never existed.
    const staleProfile = { ...PROFILE, model: STALE_MODEL } as unknown as ComparedCore;
    a.child.emit(readyFrame('CANON-STALE', staleProfile));

    // ARRIVAL CALIBRATION: it was rejected, and it genuinely arrived to be rejected. Without
    // this, "the profile did not change" is equally satisfied by a frame that never landed.
    const rejected = await waitFor(() => staleRejections(rig).length > rejectionsBefore);
    expect(rejected, 'the stale READY must arrive AND be rejected').toBe(true);
    const last = staleRejections(rig).at(-1);
    expect(last?.detail).toBe(`from=${a.generation} current=${b.generation}`);

    // It was not treated as a READY for anyone.
    expect(rig.events.filter((e) => e.event === 'worker_ready').length).toBe(readiesBefore);

    // THE CONSEQUENCE, read from the far side of the channel rather than from host state:
    // the live generation still dispatches under ITS OWN profile. Drop the source check and
    // the stale READY overwrites it, and this is where that becomes visible.
    const pending = rig.host.dispatch({ texts: ['x'], kind: 'document' });
    const requestId = await awaitDispatchedRequestId(b.child, 1);
    const dispatched = parseEmbeddingRequestBytes(requestFramesTo(b.child)[1]!.jsonBytes);
    if (!dispatched.ok) throw new Error('unreachable');
    expect(dispatched.value.executionProfile.model).toBe(PROFILE.model);
    expect(dispatched.value.executionProfile.model).not.toBe(STALE_MODEL);

    b.child.emit(successFrame(requestId, b.generation));
    const outcome = await pending;
    expect(outcome.status).toBe('ok');
    expect(outcome.generation).toBe(b.generation);

    await teardownFake(rig);
  }, 60_000);

  test.if(IS_WINDOWS)('a stale RESPONSE neither settles the live waiter nor kills the live generation', async () => {
    const rig = makeFakeRig('d4-stale-response');

    const a = await startReadyGeneration(rig, 'CANON-A', PROFILE);
    await rig.host.terminate();
    const b = await startReadyGeneration(rig, 'CANON-B', PROFILE);

    const pending = rig.host.dispatch({ texts: ['x'], kind: 'document' });
    // An array rather than a nullable local: a `let` written only inside a callback is narrowed
    // to its initializer type at the read, which makes the assertion unwritable (the D-2 arm
    // above hit exactly this). A push-only log has no narrowing to fight.
    const settled: WorkerDispatchOutcome[] = [];
    void pending.then((o) => { settled.push(o); });

    const requestId = await awaitDispatchedRequestId(b.child, 1);
    const rejectionsBefore = staleRejections(rig).length;

    // The superseded generation answers the LIVE generation's request id, echoing its OWN id —
    // a well-formed frame that would be accepted in every respect but its source.
    a.child.emit(successFrame(requestId, a.generation));

    const rejected = await waitFor(() => staleRejections(rig).length > rejectionsBefore);
    expect(rejected, 'the stale response must arrive AND be rejected').toBe(true);
    expect(staleRejections(rig).at(-1)?.detail).toBe(`from=${a.generation} current=${b.generation}`);

    // THE DISCRIMINATOR BETWEEN THE TWO REJECTIONS. Without source scoping this frame still
    // gets rejected — one clause lower, by the echo comparison — but that clause calls
    // `onWorkerGone`, which resolves every waiter `worker_failed` and marks the LIVE
    // generation dead. Same event name, opposite consequence. Asserting the event alone would
    // pass either way; asserting that the waiter is still outstanding is what separates them.
    await sleep(250);
    expect(settled.length, 'a dead generation must not settle the live generation\'s work').toBe(0);

    // And the live generation is still able to answer, which a torn-down one could not.
    b.child.emit(successFrame(requestId, b.generation));
    const outcome = await pending;
    expect(outcome.status).toBe('ok');
    expect(outcome.generation).toBe(b.generation);

    await teardownFake(rig);
  }, 60_000);

  test.if(IS_WINDOWS)('CONTROL — the same READY and response from the CURRENT generation are accepted', async () => {
    // The rig's own arrival calibration. Both arms above claim frames were REJECTED; that
    // means nothing unless this rig can also produce frames that are ACCEPTED. Same fake
    // child, same encoders, same channel — the only difference is that nothing superseded it.
    const rig = makeFakeRig('d4-current-accepted');

    const b = await startReadyGeneration(rig, 'CANON-B', PROFILE);
    const pending = rig.host.dispatch({ texts: ['x'], kind: 'document' });
    const requestId = await awaitDispatchedRequestId(b.child, 1);

    b.child.emit(successFrame(requestId, b.generation));
    const outcome = await pending;

    expect(outcome.status).toBe('ok');
    expect(outcome.generation).toBe(b.generation);
    expect(staleRejections(rig).length, 'nothing was superseded, so nothing may be rejected').toBe(0);
    // READY was accepted here, where the stale one above was not.
    expect(rig.events.filter((e) => e.event === 'worker_ready').length).toBe(1);

    await teardownFake(rig);
  }, 60_000);
});

/* ========================================================================= */
/* The SUPERVISOR CENSUS — an OS-level instrument, and what it can/cannot see */
/* ========================================================================= */

/**
 * One reading of the outer job's live process list.
 *
 * **Three states, never two.** `jobPids === null` means the job could not be opened or could
 * not be read; it does **not** mean zero. `adapter-win32.ts:307-310` states the same invariant
 * for the inner job — *"an unreadable list is never reported as an empty one"* — and it is
 * sharper here, because this census's whole job is to answer "how many supervisors exist" and
 * the answer it must never invent is "none".
 */
interface CensusSample {
  readonly atMs: number;
  /** Every live pid in the outer job, or `null` when absent/unreadable. */
  readonly jobPids: readonly number[] | null;
  readonly detail: string;
  /** Those job members that announced themselves as supervisors. */
  readonly supervisorPids: readonly number[];
}

/**
 * Every process a census arm creates, and every custody handle it holds.
 *
 * **Nothing outlives the file.** Swept BY PID, never by image name — the runner, this test
 * process and these fixtures are all the same executable, so an image-name sweep would kill
 * the suite running it.
 */
const spawnedCensusPids: number[] = [];
const censusDisposers: Array<() => Promise<void>> = [];

/**
 * The pids that have announced themselves as supervisors, from their own marker files.
 *
 * Read fresh on every sample rather than accumulated, so a marker written mid-episode is
 * picked up. The set only ever grows on disk; liveness is the job's business, not this
 * function's — a pid that announced and then died simply stops appearing in `jobPids`.
 */
function announcedSupervisors(dir: string): Set<number> {
  const raw = join(dir, 'raw');
  const out = new Set<number>();
  if (!existsSync(raw)) return out;
  for (const name of readdirSync(raw)) {
    const m = /^sup-(\d+)\.json$/.exec(name);
    if (m !== null) out.add(Number(m[1]));
  }
  return out;
}

/**
 * Read the outer job by the name the singleton derives, and census its members.
 *
 * **Opening and closing a handle here is safe, and the reason is worth stating** because
 * `KILL_ON_JOB_CLOSE` makes the opposite plausible. `election.ts:565-577` transfers the
 * ownership handle *into* the supervisor and closes the elector's copy inside the transaction,
 * so a live supervisor always holds one — this census can never be the last handle while
 * there is anything to count. When there is nothing alive the job is already gone and the open
 * fails, which is the `null` case above.
 */
function censusOnce(dir: string, announced: ReadonlySet<number>): CensusSample {
  const names = resolveSingletonNames(dir);
  let lastError = 0;
  for (const name of names.openNames) {
    const opened = w32.openJobByName(name);
    if (opened.handle === w32.NULL_HANDLE) { lastError = opened.error; continue; }
    try {
      const list = w32.readJobProcessIds(opened.handle);
      if (!list.ok || list.assigned === null) {
        return { atMs: Date.now(), jobPids: null, detail: `unreadable(${list.error})`, supervisorPids: [] };
      }
      const pids = list.pids.slice(0, list.assigned);
      return {
        atMs: Date.now(), jobPids: pids, detail: `read:${name}`,
        supervisorPids: pids.filter((p) => announced.has(p)),
      };
    } finally {
      w32.closeHandle(opened.handle);
    }
  }
  return { atMs: Date.now(), jobPids: null, detail: `absent(${lastError})`, supervisorPids: [] };
}

/** Sample the census continuously. 50 ms is 20 Hz — twice the brief's ≥ 10 Hz floor. */
function startCensus(dir: string, intervalMs = 50): { stop(): CensusSample[] } {
  const samples: CensusSample[] = [censusOnce(dir, announcedSupervisors(dir))];
  const timer = setInterval(() => {
    samples.push(censusOnce(dir, announcedSupervisors(dir)));
  }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return { stop(): CensusSample[] { clearInterval(timer); return samples; } };
}

/**
 * A supervisor stand-in that ANNOUNCES itself and then stays alive to be counted.
 *
 * Spawned through the production chain — a client's `autoStart` names it as `supervisorEntry`,
 * so `election.ts`'s `createSupervisorSpawn` renders the real six-flag argv and
 * `spawnCustodiedSupervisor` puts it in the real outer job. It never binds an endpoint or
 * serves: its only job is to be a **countable second supervisor** if one is ever elected.
 *
 * **It must outlive the sampling interval, and that is not padding.** A successor that exited
 * immediately would be invisible at 20 Hz, and "no second supervisor was ever seen" would be
 * satisfied by a race rather than by the property.
 */
const CENSUS_SUCCESSOR_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const R = argv[argv.indexOf('--runtime-dir') + 1];
const raw = path.join(R, 'raw');
fs.mkdirSync(raw, { recursive: true });
fs.writeFileSync(path.join(raw, 'sup-' + process.pid + '.json'),
  JSON.stringify({ pid: process.pid, argv, at: Date.now() }));
const deadline = Date.now() + 60000;
const tick = setInterval(() => {
  if (fs.existsSync(path.join(R, 'stop-successors')) || Date.now() > deadline) {
    clearInterval(tick);
    process.exit(0);
  }
}, 50);
`;

/**
 * A real client process: real `BrokerClient`, real `autoStart`, no overrides.
 *
 * **Repair must be genuinely reachable, or "no client repaired" is free.** `runRepair` is
 * gated on `autoStart` being present, so a client without it cannot repair and would satisfy
 * the census trivially. This one composes the real backend through `client.ts`'s own dynamic
 * imports, exactly as production does.
 *
 * It rebuilds the profile from `PROFILE_INPUTS` plus the shared
 * `RUNTIME_DEFAULT_SESSION_OPTIONS` rather than receiving a serialized `ComparedCore`, so the
 * two sides cannot drift through a JSON round-trip.
 */
const CENSUS_CLIENT_SOURCE = (clientUrl: string, availUrl: string, profileUrl: string): string => `
import fs from 'node:fs';
import net from 'node:net';

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { BrokerClient } = await import(${JSON.stringify(clientUrl)});
const { AvailabilitySeam } = await import(${JSON.stringify(availUrl)});
const { buildComparedCore, RUNTIME_DEFAULT_SESSION_OPTIONS } = await import(${JSON.stringify(profileUrl)});

const expectedProfile = buildComparedCore({
  ...job.profileInputs, sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
});
const seam = new AvailabilitySeam();
const reasons = [];
seam.subscribe((u) => { reasons.push(u.reason); });

const client = new BrokerClient(
  // CP-stm-106 G1 (§2.2 follow guard mode_mismatch): a CPU-profile client declares explicit CPU-only
  // mode, as makeClient does; a default (GPU-mode) client refuses to follow a CPU supervisor.
  { runtimeDirectory: job.runtimeDirectory, expectedProfile, embeddingMode: 'cpu_only', handshakeTimeoutMs: job.handshakeTimeoutMs },
  {
    connect: (endpoint) => new Promise((resolve, reject) => {
      const s = net.connect(endpoint);
      s.once('connect', () => { resolve(s); });
      s.once('error', reject);
    }),
    nowMs: () => Date.now(),
    availability: seam,
    pid: process.pid,
    startTime: String(Date.now()),
    autoStart: job.autoStart,
  },
);

// Armed BEFORE the gate: the parent must observe arming while this process is still running,
// so the marker is a FILE rather than a stream drained at EOF.
fs.writeFileSync(job.resultPath + '.armed', String(process.pid));
const gateDeadline = Date.now() + 120000;
while (!fs.existsSync(job.startGate) && Date.now() < gateDeadline) {
  await new Promise((r) => { setTimeout(r, 2); });
}

let served = false;
let attempts = 0;
const deadline = Date.now() + job.serveDeadlineMs;
while (Date.now() < deadline) {
  attempts += 1;
  try {
    const vectors = await client.embed({ kind: 'document', texts: [job.text], serviceClass: 'foreground' });
    if (vectors[0] !== null && vectors[0] !== undefined) { served = true; break; }
  } catch (e) {
    reasons.push('threw:' + String((e && e.message) || e));
  }
  await new Promise((r) => { setTimeout(r, job.retryMs); });
}

// Written synchronously before teardown: a socket close that throws must not cost the evidence.
fs.writeFileSync(job.resultPath, JSON.stringify({
  tag: job.tag, pid: process.pid, served, attempts,
  repairTrace: [...client.lastRepairTrace()],
  reasons,
}));
process.exit(served ? 0 : 7);
`;

interface CensusClientResult {
  readonly tag: string;
  readonly pid: number;
  readonly served: boolean;
  readonly attempts: number;
  readonly repairTrace: string[];
  readonly reasons: string[];
}

/** Lay down the two fixtures a census scenario needs, and return their paths. */
function scaffoldCensusFixtures(dir: string): { successorEntry: string; clientEntry: string } {
  const successorEntry = join(dir, 'census-successor.mjs');
  writeFileSync(successorEntry, CENSUS_SUCCESSOR_SOURCE);
  const clientEntry = join(dir, 'census-client.mjs');
  writeFileSync(clientEntry, CENSUS_CLIENT_SOURCE(
    pathToFileURL(join(SRC, 'client.ts')).href,
    pathToFileURL(join(SRC, 'availability.ts')).href,
    pathToFileURL(join(SRC, 'execution-profile.ts')).href,
  ));
  return { successorEntry, clientEntry };
}

/* ========================================================================= */
/* §4.4 / DD-10 — a supervisor AT ITS CAP is refused, never repaired          */
/* ========================================================================= */

/**
 * **The negative the Stage-B contract audit named as owed, in its own words:** *"an arm in
 * which a live supervisor at cap survives repair is owed either way."*
 *
 * The audit established by source trace that `accept()`-then-`destroy()` at
 * `MAX_PRE_HANDSHAKE_CONNECTIONS` reached a client as a bare peer close → `unreachable` →
 * `endpoint_unreachable`, which is a DD-10 repair trigger whose destructive branch is gated on
 * `treeLiveness` — and liveness answers **alive**, because the supervisor is alive. A busy
 * supervisor was a repairable one, and the busier the host the likelier the repair.
 *
 * §4.4 now writes one content-free `busy` frame before closing, so the peer classifies
 * `endpoint_busy` and triage refuses it as `peer_busy`.
 *
 * **Why this arm is not vacuous, stated because it easily could be.** "No repair happened" is
 * satisfied trivially by a client that *cannot* repair — and `makeClient` is exactly such a
 * client, because it composes no `autoStart` and `runRepair` is gated on it. This arm
 * therefore builds a client **with** `autoStart` and **without** `electOverride` or
 * `repairOverride`, which is the composition that reaches the real backend through its own
 * dynamic imports. Repair is genuinely reachable here; it is simply not taken. The cap is
 * separately witnessed by `pre_handshake_cap_refused`, so "the client was refused" cannot be
 * satisfied by a cap that was never hit.
 */
describe('CP-063 §4.4 — the pre-handshake cap refuses with a typed frame, and is not repair-eligible', () => {
  const CAP = 2;

  test.if(IS_WINDOWS)('DECISIVE — a live supervisor at its cap survives a repair-capable client, then serves it', async () => {
    const rig = makeRunRig('cap-refusal', {
      mode: 'echo',
      // Deterministic rather than raced. At production values this means holding 16 sockets
      // inside a 5,000 ms handshake deadline, and a flake would be indistinguishable from the
      // defect under test. The code path exercised is the production one.
      maxPreHandshakeConnections: CAP,
      handshakeDeadlineMs: 60_000,
    });
    expect(await awaitServing(rig)).toBe(true);

    // A successor that exits at once, so a spawn reached under mutation leaves nothing behind.
    const noopSuccessor = join(rig.dir, 'noop-successor.mjs');
    writeFileSync(noopSuccessor, 'process.exit(0);\n');

    // ---- saturate the cap with raw PRE-HANDSHAKE sockets ----
    // They connect and send nothing, so each sits in `awaiting_hello` and counts against
    // `pendingConnectionCount` — the population §4.4's cap actually bounds.
    const held: Socket[] = [];
    for (let i = 0; i < CAP; i += 1) {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const s = connect(rig.endpoint);
        s.once('connect', () => { resolve(s); });
        s.once('error', reject);
      });
      held.push(socket);
      openSockets.push(socket);
    }

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = new BrokerClient(
      { runtimeDirectory: rig.dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 5_000 },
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
        // **Repair is REACHABLE here.** No `electOverride`, no `repairOverride`: `runRepair`
        // composes the real custody backend and the real election lock through its own
        // string-literal dynamic imports, exactly as production does.
        autoStart: {
          supervisorEntry: noopSuccessor,
          workerEntry: join(rig.dir, 'worker.mjs'),
          cacheRoot: join(rig.dir, 'cache'),
          buildIdentity: 'cp063-cap-refusal',
          executionProvider: 'cpu',
          lockWaitMs: 2_000,
          startWaitMs: 400,
          startPollMs: 50,
          failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
        },
      },
    );

    const refusedOut = await client.embed({
      kind: 'query', texts: ['at the cap'], serviceClass: 'foreground',
    });

    // ---- the cap was GENUINELY reached — without this the arm proves nothing ----
    expect(rig.supEvents, 'the cap must actually have refused someone').toContain('pre_handshake_cap_refused');

    // ---- and repair was NOT entered, though it was reachable ----
    const trace = client.lastRepairTrace();
    expect(trace, 'triage must refuse a busy peer before the lock').not.toContain('repair_triage_passed');
    expect(trace).not.toContain('repair_lock_held');
    expect(trace.length).toBe(0);

    // `unavailable`, not `unreachable`: the peer answered and said it was working. Under the
    // pre-fix close this is `unreachable`, so the reason flips with the frame.
    expect(refusedOut).toEqual([null]);
    expect(events.length).toBe(1);
    expect(events[0]?.reason).toBe('unavailable');

    // ---- the supervisor is untouched, and serves once the cap clears ----
    // "All eventually served" is the other half of the claim: a refusal that permanently
    // denied the client would satisfy every assertion above.
    for (const s of held) { try { s.destroy(); } catch { /* gone */ } }
    expect(await waitFor(() => rig.supEvents.includes('pre_handshake_cap_refused'))).toBe(true);

    const servedOut = await client.embed({
      kind: 'query', texts: ['after the cap cleared'], serviceClass: 'foreground',
    });
    expect(servedOut.length).toBe(1);
    expect(servedOut[0], 'the same supervisor must serve once its cap clears').not.toBeNull();
  }, 120_000);
});

/* ========================================================================= */
/* The census instrument, CALIBRATED before anything is concluded from it     */
/* ========================================================================= */

/**
 * **Four readings, because a census that cannot be wrong establishes nothing.**
 *
 * The two arms below conclude "exactly one supervisor" and "never two" from this instrument.
 * Both conclusions are of the form *nothing was seen*, which is exactly what a broken census
 * reports. So it is passed a positive case and two **confusable** negatives first, and the
 * negatives are chosen to fail in the two different ways this instrument actually could:
 *
 *   - a live process **in the job** that is not a supervisor — tests that membership alone is
 *     not treated as supervisor-hood;
 *   - a live process that **announces itself a supervisor but is not in the job** — the sharp
 *     one, because it is what distinguishes reading OS job membership from reading the marker
 *     files. A census implemented by globbing `sup-*.json` would pass every other check here
 *     and fail this one.
 */
describe('CP-063 — the supervisor census discriminates', () => {
  test.if(IS_WINDOWS)('absence is not zero; a member is counted; a non-member and a non-supervisor are not', async () => {
    const dir = join(ROOT, 'census-cal');
    mkdirSync(join(dir, 'run'), { recursive: true });
    mkdirSync(join(dir, 'raw'), { recursive: true });

    // (1) ABSENCE. Nothing has ever been spawned here, so the named job does not exist.
    const cold = censusOnce(dir, announcedSupervisors(dir));
    expect(cold.jobPids, 'an absent job reads as null, NEVER as an empty list').toBeNull();
    expect(cold.detail).toContain('absent');

    const announcing = join(dir, 'announcing.mjs');
    writeFileSync(announcing, CENSUS_SUCCESSOR_SOURCE);
    const silent = join(dir, 'silent.mjs');
    writeFileSync(silent,
      'const t = setInterval(() => {}, 50);\nsetTimeout(() => { clearInterval(t); process.exit(0); }, 60000);\n');

    const address = await custody.deriveTreeAddress(dir);
    expect(address.ok, 'the tree address must derive').toBe(true);
    if (!address.ok) throw new Error('unreachable');

    const spawnInto = async (script: string, args: readonly string[]): Promise<number> => {
      const c = await custody.spawnCustodiedSupervisor({
        executablePath: process.execPath,
        arguments: [script, ...args],
        workingDirectory: join(dir, 'run'),
        environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      }, address.value);
      expect(c.ok, 'the custodied spawn must succeed').toBe(true);
      if (!c.ok) throw new Error('unreachable');
      const pid = c.value.supervisor.processId;
      spawnedCensusPids.push(pid);
      censusDisposers.push(async () => { await c.value.dispose(); });
      return pid;
    };

    // (2) POSITIVE — an announcing job member is counted.
    const memberPid = await spawnInto(announcing, ['--runtime-dir', dir]);
    expect(await waitFor(() => announcedSupervisors(dir).has(memberPid), 20_000),
      'the member must announce itself').toBe(true);
    const withMember = censusOnce(dir, announcedSupervisors(dir));
    expect(withMember.jobPids, 'the job is readable once a member exists').not.toBeNull();
    expect(withMember.jobPids, 'and the member is in it').toContain(memberPid);
    expect(withMember.supervisorPids, 'and it counts as a supervisor').toContain(memberPid);

    // (3) CONFUSABLE NEGATIVE — in the job, but never announced.
    const silentPid = await spawnInto(silent, []);
    expect(await waitFor(() => {
      const s = censusOnce(dir, announcedSupervisors(dir));
      return s.jobPids !== null && s.jobPids.includes(silentPid);
    }, 20_000), 'the silent process must join the job').toBe(true);
    const withSilent = censusOnce(dir, announcedSupervisors(dir));
    expect(withSilent.jobPids, 'the silent process IS a job member').toContain(silentPid);
    expect(withSilent.supervisorPids, 'but is NOT counted as a supervisor').not.toContain(silentPid);

    // (4) THE SHARP NEGATIVE — announces, but is not in the job. A marker-file census passes
    //     (2) and (3) and fails here; that is the whole point of running it.
    const outsider = Bun.spawn([process.execPath, announcing, '--runtime-dir', dir], {
      cwd: join(dir, 'run'),
      env: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    spawnedCensusPids.push(outsider.pid);
    expect(await waitFor(() => announcedSupervisors(dir).has(outsider.pid), 20_000),
      'the outsider must announce itself, or this negative tests nothing').toBe(true);
    const withOutsider = censusOnce(dir, announcedSupervisors(dir));
    expect(withOutsider.jobPids, 'the outsider is NOT a job member').not.toContain(outsider.pid);
    expect(withOutsider.supervisorPids,
      'so it is not counted — the census reads job membership, not marker files')
      .not.toContain(outsider.pid);

    // (5) DEATH returns the census to absent/empty, so "zero" is reachable for a real reason.
    writeFileSync(join(dir, 'stop-successors'), '1');
    try { outsider.kill(); } catch { /* already gone */ }
    const tree = await custody.openTreeByAddress(address.value);
    if (tree.ok) { await tree.value.terminate(1); await tree.value.dispose(); }
    expect(await waitFor(() => {
      const s = censusOnce(dir, announcedSupervisors(dir));
      return s.jobPids === null || s.jobPids.length === 0;
    }, 30_000), 'after termination the census must read empty or absent').toBe(true);
  }, 180_000);
});

/* ========================================================================= */
/* CENSUS (a) — 20 real client processes against a supervisor AT ITS CAP      */
/* ========================================================================= */

/**
 * **The census the Stage-B contract audit asked for, with real client processes.**
 *
 * The cap arm above establishes the same safety property through the *repair/election*
 * instrument: `lastRepairTrace().length === 0` entails no election ran. That is a sound
 * inference and it was disclosed as standing in for a census. This arm asks the question the
 * operating system can answer instead: **across the whole episode, was a second supervisor
 * ever created?**
 *
 * Twenty real client processes contend for one supervisor whose pre-handshake cap is 3, so
 * refusal is not incidental — most of them meet it. Each is repair-capable (real `autoStart`,
 * no `electOverride`/`repairOverride`), and each names {@link CENSUS_SUCCESSOR_SOURCE} as its
 * `supervisorEntry`, so a repair that fired would spawn a **countable** supervisor into the
 * real outer job through the real `election.ts` chain.
 *
 * ## What the census counts here, stated exactly rather than implied
 *
 * `makeRunRig` runs the supervisor **in this process** with `outerTree: null` — putting the
 * test runner in a kill-on-close job is pass 9's recorded hazard. So the OS census counts
 * *spawned* supervisors, and the in-process one is accounted separately by the fact that it is
 * still serving. The claim "exactly one supervisor at every sample" is therefore: **zero
 * spawned supervisors in the outer job at every sample, and the one in-process supervisor
 * still serving at the end.**
 *
 * **`process.pid` is deliberately NOT the identity witness.** For an in-process supervisor it
 * cannot change, so asserting it would be a check that cannot fail. What can change — and what
 * a successor election would change — is the published generation, so `R/token` and
 * `R/endpoint` are compared byte-for-byte across the episode instead.
 */
describe('CP-063 §4.4 — CENSUS: a live supervisor at its cap survives 20 repair-capable clients', () => {
  const CAP = 3;
  const CLIENTS = 20;

  test.if(IS_WINDOWS)('DECISIVE — no successor is ever spawned, no client repairs, all are served', async () => {
    // **A worker with latency, deliberately.** Against a zero-latency fixture all twenty
    // clients were served in ~750 ms, the cap barely bound, and the census had almost no
    // episode to observe (measured: 5 samples). 120 ms per dispatch makes the contention real
    // — twenty clients through a cap of three — so the refusal path is genuinely exercised and
    // the census watches a multi-second episode rather than a blink.
    const rig = makeRunRig('cap-census', {
      mode: 'slow',
      delayMs: 120,
      maxPreHandshakeConnections: CAP,
      handshakeDeadlineMs: 60_000,
    });
    expect(await awaitServing(rig), 'the rig must be serving before the clients start').toBe(true);

    const { successorEntry, clientEntry } = scaffoldCensusFixtures(rig.dir);
    const startGate = join(rig.dir, 'start-gate');

    const tokenBefore = readFileSync(join(rig.dir, 'token'), 'utf8');
    const endpointBefore = readFileSync(join(rig.dir, 'endpoint'), 'utf8');

    const jobs = Array.from({ length: CLIENTS }, (_, i) => {
      const tag = `c${i}`;
      const resultPath = join(rig.dir, 'raw', `client-${tag}.json`);
      const jobPath = join(rig.dir, `job-${tag}.json`);
      writeFileSync(jobPath, JSON.stringify({
        tag,
        runtimeDirectory: rig.dir,
        handshakeTimeoutMs: 30_000,
        profileInputs: PROFILE_INPUTS,
        text: `census client ${tag}`,
        serveDeadlineMs: 90_000,
        retryMs: 150,
        resultPath,
        startGate,
        autoStart: {
          supervisorEntry: successorEntry,
          workerEntry: join(rig.dir, 'worker.mjs'),
          cacheRoot: join(rig.dir, 'cache'),
          buildIdentity: 'cp063-cap-census',
          executionProvider: 'cpu',
          lockWaitMs: 2_000,
          startWaitMs: 3_000,
          startPollMs: 50,
          failureBound: { threshold: 8, windowMs: 600_000, cooldownMs: 0 },
        },
      }));
      return { tag, jobPath, resultPath };
    });

    const children = jobs.map((j) => Bun.spawn([process.execPath, clientEntry, j.jobPath], {
      cwd: join(rig.dir, 'run'),
      env: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      stdio: ['ignore', 'ignore', 'pipe'],
    }));
    for (const c of children) spawnedCensusPids.push(c.pid);

    // All twenty arm themselves first, so the contention is real rather than a staggered
    // sequence of interpreter starts in which each client discovers the previous one's work.
    expect(await waitFor(() => jobs.every((j) => existsSync(`${j.resultPath}.armed`)), 120_000),
      'all clients must arm before the gate opens').toBe(true);

    // **Saturate the cap with raw pre-handshake sockets and HOLD it past M-3's re-probe gap.**
    //
    // Measured, not anticipated: without this the arm passed under mutation M-C1 (the typed
    // `busy` frame dropped). Twenty clients clear a cap of three in ~3 s, so no client ever
    // sustained the `M3_REPROBE_GAP_UNREACHABLE_MS` = 5,250 ms of *consecutive* unreachable
    // that DD-10's second probe needs — the defect was real and simply did not manifest here,
    // while the single-client cap arm above (which holds its sockets for the whole episode)
    // killed the mutant outright. An arm that cannot fail when the property it names breaks is
    // not measuring that property, so the contention is made SUSTAINED rather than transient.
    const held: Socket[] = [];
    for (let i = 0; i < CAP; i += 1) {
      const sock = await new Promise<Socket>((resolve, reject) => {
        const s = connect(rig.endpoint);
        s.once('connect', () => { resolve(s); });
        s.once('error', reject);
      });
      held.push(sock);
      openSockets.push(sock);
    }

    // 100 Hz — ten times the brief's ≥ 10 Hz floor, so a successor that lived only a few
    // hundred milliseconds could not slip between samples.
    const census = startCensus(rig.dir, 10);
    writeFileSync(startGate, '1');

    // Released comfortably past the 5,250 ms gap, so a client that is going to complete a
    // repair has the room to do it — and then the cap clears and everyone is served, which is
    // what keeps "the refusal is not permanent" a real assertion rather than a hope.
    const releaseHeld = setTimeout(() => {
      for (const s of held) { try { s.destroy(); } catch { /* already gone */ } }
    }, 7_000);
    (releaseHeld as unknown as { unref?: () => void }).unref?.();

    const exits = await Promise.all(children.map((c) => c.exited));
    clearTimeout(releaseHeld);
    for (const s of held) { try { s.destroy(); } catch { /* already gone */ } }
    const samples = census.stop();

    /* ---- the OS census ------------------------------------------------------------- */
    expect(samples.length, 'the census must actually have sampled').toBeGreaterThan(10);
    const populated = samples.filter((s) => s.supervisorPids.length > 0);
    expect(populated.map((s) => ({ at: s.atMs, pids: [...s.supervisorPids] })),
      'NO successor supervisor may exist at ANY sample').toEqual([]);

    /* ---- the published generation is the one that started -------------------------- */
    expect(readFileSync(join(rig.dir, 'token'), 'utf8'),
      'R/token is unchanged — no successor rotated the generation').toBe(tokenBefore);
    expect(readFileSync(join(rig.dir, 'endpoint'), 'utf8'),
      'R/endpoint is unchanged').toBe(endpointBefore);

    /* ---- the cap was genuinely reached, and no client repaired --------------------- */
    expect(rig.supEvents, 'the cap must actually have been hit, or "refused" is free')
      .toContain('pre_handshake_cap_refused');

    const results = jobs.map((j) => JSON.parse(readFileSync(j.resultPath, 'utf8')) as CensusClientResult);

    // **What is asserted is that no repair COMPLETES, and the weaker claim is disclosed
    // rather than asserted away.**
    //
    // The first run of this arm found one client of twenty reaching
    // `["repair_triage_passed", "repair_lock_held"]` against a live, healthy, serving
    // supervisor. **The observation is real and is kept. The mechanism first offered for it
    // was inferred from the trace shape and has since been MEASURED FALSE** — see the B6
    // probes (`stage-b/harness/b6`, evidence §b6). The retracted explanation was that the
    // named-pipe instance limit refuses at *connect*, where no supervisor code path can write
    // D2's typed frame, so the client classifies `endpoint_unreachable`. Measured on this
    // runtime (Bun 1.3.14 / Windows 10.0.19045), that cannot happen in this arm's window:
    //
    //   - a connect against a pipe with no free instance does **not** error. It BLOCKS, and
    //     succeeds as soon as the listener frees one — 200/200 connected against a listener
    //     whose accept loop was starved for 10 s, every client waiting the block out;
    //   - it errors only after ~30,005 ms (Win32 `WaitNamedPipeW`), and then `ECONNREFUSED`,
    //     never `ENOENT` (which is the *absent*-pipe code, returned in ~3 ms).
    //
    // This arm's whole episode is ~7-10 s, so no connect here can have produced an error at
    // all. The `unreachable` therefore arose AFTER the connect succeeded — `'peer closed'`,
    // a flight-1 write failure, or the handshake deadline — i.e. somewhere on D2's own
    // refusal path, where the supervisor writes the busy frame and then closes. Which of
    // those it was is **not established**, and is deliberately not guessed at a second time.
    //
    // D3's widening then makes an `unreachable` observation against a **present** pair
    // repair-eligible, which is why the lock was taken. It stopped there: M-3's
    // two-consecutive-probe rule is what held the line, and the census above is what proves
    // nothing was destroyed.
    //
    // So `trace.length === 0` would assert a falsehood. Asserting the triage entry's PRESENCE
    // would be worse — it is a load-dependent race, and an arm that required it would be flaky
    // by construction. The safety property holds either way, and it is the one that matters.
    const ADVANCED: readonly string[] = [
      'repair_probe_failed_first', 'repair_probe_failed_second',
      'repair_successor_elected', 'repair_successor_not_started', 'repair_tree_terminated', 'repair_stuck_draining_confirmed',
    ];
    const advanced = results.filter((r) => r.repairTrace.some((s) => ADVANCED.includes(s)));
    const triaged = results.filter((r) => r.repairTrace.length > 0);
    expect(advanced.map((r) => ({ tag: r.tag, trace: r.repairTrace })),
      'NO client may advance past the election lock against a live, serving supervisor'
      + ` — ${String(triaged.length)}/${String(CLIENTS)} entered triage: `
      + JSON.stringify(triaged.map((r) => r.repairTrace))).toEqual([]);

    /* ---- and the refusal was not permanent ----------------------------------------- */
    const unserved = results.filter((r) => !r.served);
    expect(unserved.map((r) => ({ tag: r.tag, attempts: r.attempts, reasons: r.reasons })),
      'every client is eventually served by the SAME supervisor').toEqual([]);
    expect(exits.every((c) => c === 0), `all clients exit 0 — got ${JSON.stringify(exits)}`).toBe(true);

    // At least one client had to retry, or the cap never bit and this arm proves nothing about
    // busy refusal. `pre_handshake_cap_refused` above says the supervisor refused; this says a
    // client experienced it.
    expect(results.some((r) => r.attempts > 1),
      'at least one client must have been refused and retried').toBe(true);

    rig.stop();
  }, 300_000);
});

/* ========================================================================= */
/* CENSUS (b) — a RETIRING supervisor is never doubled                        */
/* ========================================================================= */

/** Is anything accepting connections on this endpoint right now? */
function connectProbe(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(endpoint);
    const done = (ok: boolean): void => { try { s.destroy(); } catch { /* gone */ } resolve(ok); };
    s.once('connect', () => { done(true); });
    s.once('error', () => { done(false); });
  });
}

/**
 * Wait until the endpoint stops accepting — i.e. until §4.9's teardown has closed it.
 *
 * **A raw socket, deliberately, and not a client request.** §4.9's idle rule is
 * *request*-based: every accepted dispatch advances `lastAcceptedAtMs`, so a client polling
 * `embed()` through the idle window would hold the supervisor open forever and the arm would
 * measure a retirement that never happened. A connect-and-drop touches the admission path
 * without accepting a dispatch, so the clock the rule reads is untouched.
 */
async function awaitEndpointClosed(endpoint: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!await connectProbe(endpoint)) return true;
    await sleep(25);
  }
  return false;
}

/**
 * **The emergent property, observed rather than entailed.**
 *
 * The lease-first ordering closes the doubling hazard *by construction*, and M-1 already proves
 * the ordering load-bearing. What neither establishes is the property itself: that across a
 * live idle exit, with a repair-capable client racing it, **two supervisors never coexist**.
 * That is what this samples for — though sampling a property is not the same as attributing it
 * to a mechanism, and the scope section below states exactly which of the two this arm delivers.
 *
 * ## What this arm establishes, and what it does NOT — corrected 2026-09-05 (re-verification F-1)
 *
 * **This rig runs the retiring supervisor and this client in ONE process on ONE thread**
 * (`makeRunRig` → `runSupervisor` on `productionElectionLock`; `new BrokerClient` below), and a
 * Win32 named mutex is **re-entrant per thread** — an owning thread's further waits return at
 * once with an incremented recursion count. Measured with a cross-process positive control
 * (`WAIT_TIMEOUT` while the parent holds) and a post-release negative control. So between these
 * two participants the election lease **excludes nothing**.
 *
 * **Established here:** the repair actor's *non-destructive behaviour* across a real idle exit —
 * it passes triage, takes the lock, fails one probe and then does nothing (asserted below: no
 * second failure, no termination, no repair-elected successor, and no sample showing two) — and
 * the *auto-start* successor path, `generationsOpened === 1`, the successor arriving through
 * `shouldAutoStart` rather than through repair.
 *
 * **NOT established: that the LEASE is what prevents a doubling.** It cannot be, in this
 * topology. The arm is *unattributive*, not blind — a doubling would still have been counted had
 * one occurred, which is what the anti-vacuity assertion protects. D1's exclusion rests instead
 * on the source ordering (the lease is acquired before `supervisor.stop()` and released after the
 * compare-and-remove, so the whole endpoint-down/pair-present interval is under it) and on
 * mutation **M-1**, whose arms inject a `ControlledLock` and are therefore untouched by
 * re-entrancy. A cross-process observation is a Phase-D field-test observable — the same item
 * §9.1 item 13's two-process holder-crash arm names.
 *
 * The name below still says DECISIVE. It is decisive for the assertions it makes; it is **not**
 * decisive for lease exclusion. The name is left alone deliberately, because the evidence's
 * failing/passing-name accounting is keyed to it; renaming it is queued for Rev 47.
 *
 * ### The retracted record, kept because the error is the instructive part
 *
 * ~~*"Coexistence is NOT producible at shipped constants, and the measurement says why."*~~ A
 * pre-D1 confusable negative was built, run, and then removed along with the production seam
 * written to drive it (`RunSupervisorOptions.unleasedEndpointCloseForTest`), on the ground that
 * it produced observations **indistinguishable** from the shipped order — same trace
 * `["repair_triage_passed", "repair_lock_held", "repair_probe_failed_first"]`, retirement
 * completing at **+3,245 ms** against the pre-D1 arm's **+3,246 ms**, and unmoved by four
 * interventions: holding the worker's exit (`stopHoldMs`), raising the teardown lease wait to
 * 20,000 ms, cutting the client handshake timeout to 500 ms, and cutting §4.7's start wait to
 * 200 ms, with the lease acquired *uncontended on the first attempt every time*.
 *
 * That was explained here as **"M-3 does not hold the election lease across its 5,250 ms
 * re-probe gap"**, and that sentence is **false about the shipped code**: `runRepair` acquires
 * the lease, opens its `try`, sleeps the gap *inside* it, and releases in the `finally`
 * (`monitor.ts:754`, `:761`, `:901-903`, `:996-999`, whose own comment states it owns the lease
 * for the whole sequence). The real account of those numbers is the per-thread re-entrancy
 * above: the seam could not have discriminated **in this rig**, cross-process it would have, and
 * its revert therefore rests on an instrument artefact and is re-opened as a cost call. Do not
 * re-derive the retracted conclusion from the numbers — they are consistent with both orderings
 * precisely because the instrument could not tell them apart.
 *
 * **What keeps this arm from being vacuous instead:** the calibration block proves the census
 * discriminates in general, and the arm itself asserts that the census **saw** the successor
 * in this very runtime directory. "Never two" is therefore a measurement by an instrument
 * demonstrably counting, not the silence of a blind one.
 *
 * ## What "two supervisors" means for an in-process rig, stated exactly
 *
 * The OS census counts *spawned* supervisors in the outer job; the rig's own supervisor runs
 * in this process (`outerTree: null`, pass 9's hazard) and is counted by whether it has
 * finished retiring. **And that asymmetry is the very reason doubling is producible here**: a
 * repair terminates the tree *by address*, and the in-process supervisor is not in it, so it
 * survives the termination and goes on owning its worker while a successor is elected beside
 * it. That is M-2's shape reached through §4.9 instead of through the cap.
 */
describe('CP-063 §4.9 — CENSUS: a retiring supervisor is never doubled', () => {
  interface RetirementObservation {
    readonly samples: CensusSample[];
    readonly retiredAtMs: number | null;
    readonly maxTotal: number;
    readonly doubledAt: Array<{ atMs: number; spawned: number[]; retired: boolean }>;
    readonly generationsOpened: number;
    readonly repairTrace: string[];
    /** Everything needed to explain an unexpected result WITHOUT another guess. */
    readonly timeline: string;
  }

  async function runRetirement(name: string): Promise<RetirementObservation> {
    // `makeRunRig` already fixes `idlePollMs` at 50, so a 1,200 ms window is sampled ~24 times.
    //
    // **`stopHoldMs` is what makes the retirement window real, and it is required by BOTH
    // arms.** The `echo` worker exits the instant stdin closes, so `host.stop()`'s 2,000 ms
    // race resolved in ~50 ms and the whole window between the endpoint closing and the pair
    // being removed was ~100 ms. The supervisor then won every lease race and the pre-D1
    // negative could not reproduce the defect at all (measured: `maxTotal` 1, not 2). Holding
    // the worker's exit makes `host.stop()` burn its bound, so the window is the one the
    // shipped constants actually permit. The positive arm gets the same window, which
    // strengthens it: it no longer passes merely because there was nothing to exploit.
    const rig = makeRunRig(name, {
      mode: 'echo',
      idleShutdownMs: 1_200,
      stopHoldMs: 5_000,
    });
    expect(await awaitServing(rig), `${name}: the rig must serve before it retires`).toBe(true);

    const { successorEntry } = scaffoldCensusFixtures(rig.dir);

    let retiredAtMs: number | null = null;
    void rig.exit.then(() => { retiredAtMs = Date.now(); }, () => { retiredAtMs = Date.now(); });

    const seam = new AvailabilitySeam();
    const client = new BrokerClient(
      // **Short, because the window it has to act inside is short.** `host.stop()` caps the
      // pre-`tryAcquire` stretch of the pre-D1 order at its own 2,000 ms race, so a client
      // spending 5,000 ms on a handshake timeout cannot take the election lock before the
      // retiring supervisor reaches it — measured, and the reason the first attempt at this
      // negative saw the supervisor acquire the lease on its very first try.
      { runtimeDirectory: rig.dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 500 },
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
        // Repair-capable, and its successor is COUNTABLE — a real election through the real
        // chain puts this fixture in the real outer job.
        autoStart: {
          supervisorEntry: successorEntry,
          workerEntry: join(rig.dir, 'worker.mjs'),
          cacheRoot: join(rig.dir, 'cache'),
          buildIdentity: 'cp063-retire-census',
          executionProvider: 'cpu',
          lockWaitMs: 2_000,
          // **200 ms, and this is the parameter that decides whether the negative is
          // reachable at all.** §4.7's bounded wait for a *starting* supervisor runs before
          // the repair path, so at 3,000 ms the client spent its whole opportunity waiting:
          // measured twice, the supervisor acquired its lease uncontended at +3,236/+3,240 ms
          // while the client was still inside that wait, and had finished retiring 3.4 s
          // before the successor came up. Nothing here is starting — the supervisor is
          // retiring — so the wait buys nothing and costs the entire window.
          startWaitMs: 200,
          startPollMs: 50,
          failureBound: { threshold: 8, windowMs: 600_000, cooldownMs: 0 },
        },
      },
    );

    // One served request first: without it, an all-null later could equally mean the client
    // never worked. It also seeds §4.9's idle clock from a real acceptance.
    const first = await client.embed({ kind: 'document', texts: ['before retirement'], serviceClass: 'foreground' });
    expect(first[0], `${name}: the supervisor must serve before it retires`).not.toBeNull();

    const t0 = Date.now();
    const census = startCensus(rig.dir, 10);

    // Nothing is sent while the idle window elapses — see `awaitEndpointClosed`.
    expect(await awaitEndpointClosed(rig.endpoint, 60_000),
      `${name}: the endpoint must close, or no retirement happened`).toBe(true);
    const closedAtMs = Date.now();

    // From here the client drives the repair path, inside the window.
    // **Stop at the FIRST successor.** The census fixture publishes no endpoint, so a client
    // left running rediscovers `no_supervisor` and elects again — measured: **eight**
    // generations opened in 60 s. §4.9's claim is about the ONE generation the retirement
    // hands over to, so the arm must stop exactly where that claim does.
    const deadline = Date.now() + 60_000;
    let served = false;
    while (Date.now() < deadline && announcedSupervisors(rig.dir).size === 0) {
      try {
        const v = await client.embed({ kind: 'document', texts: ['through retirement'], serviceClass: 'foreground' });
        if (v[0] !== null && v[0] !== undefined) { served = true; break; }
      } catch { /* the endpoint is down; that is the condition under test */ }
      await sleep(50);
    }
    // A successor must actually have been reached, or nothing was ever countable.
    expect(await waitFor(() => announcedSupervisors(rig.dir).size > 0, 30_000),
      `${name}: a successor supervisor must eventually be elected (served=${String(served)})`).toBe(true);
    const firstSuccessorAtMs = Date.now();
    // Keep sampling past the successor's arrival: coexistence, if it happens, happens HERE —
    // the successor is up while the retiring supervisor is still blocked on its lease.
    await sleep(1_500);

    const samples = census.stop();
    rig.stop();
    try { await rig.exit; } catch { /* already returned */ }

    const doubledAt = samples
      .map((s) => ({
        atMs: s.atMs,
        spawned: [...s.supervisorPids],
        retired: retiredAtMs !== null && s.atMs >= retiredAtMs,
      }))
      .filter((s) => s.spawned.length + (s.retired ? 0 : 1) >= 2);
    const maxTotal = Math.max(...samples.map(
      (s) => s.supervisorPids.length + (retiredAtMs !== null && s.atMs >= retiredAtMs ? 0 : 1)));

    const gens = readGenerations(rig.dir);
    const rel = (t: number | null): string => (t === null ? 'never' : `+${String(t - t0)}ms`);
    const spawnedSpan = samples.filter((s) => s.supervisorPids.length > 0);
    const timeline = [
      `t0=census start; endpointClosed=${rel(closedAtMs)}`,
      `firstSuccessor=${rel(firstSuccessorAtMs)}; retired=${rel(retiredAtMs)}`,
      `samples=${String(samples.length)} spanning ${rel(samples[samples.length - 1]?.atMs ?? null)}`,
      `samplesWithSpawned=${String(spawnedSpan.length)}`
        + (spawnedSpan.length > 0
          ? ` first=${rel(spawnedSpan[0]!.atMs)} last=${rel(spawnedSpan[spawnedSpan.length - 1]!.atMs)}`
          : ''),
      `repairTrace=${JSON.stringify(client.lastRepairTrace())}`,
      `generationsOpened=${gens.status === 'ok' ? String(gens.record.generationsOpened) : gens.status}`,
    ].join(' | ');
    return {
      samples,
      retiredAtMs,
      maxTotal,
      doubledAt,
      generationsOpened: gens.status === 'ok' ? gens.record.generationsOpened : -1,
      repairTrace: [...client.lastRepairTrace()],
      timeline,
    };
  }

  test.if(IS_WINDOWS)('DECISIVE — across a live idle exit, no sample shows two supervisors', async () => {
    const o = await runRetirement('retire-census');

    expect(o.samples.length, 'the census must actually have sampled').toBeGreaterThan(10);
    expect(o.retiredAtMs, 'the supervisor must have retired').not.toBeNull();
    expect(o.doubledAt, `NO sample may show two supervisors. ${o.timeline}`).toEqual([]);
    expect(o.maxTotal, `the population never exceeds one. ${o.timeline}`).toBe(1);

    // **The anti-vacuity check, in situ.** Everything above is of the form *nothing was seen*,
    // which is exactly what a blind instrument reports. The calibration block proves the
    // census discriminates in general; this proves it was not blind **in this arm**, against
    // this runtime directory's own outer job — it did see a spawned supervisor, at samples the
    // timeline names. Without it, "never two" would be satisfiable by a census that counted
    // nothing at all.
    const withSpawned = o.samples.filter((s) => s.supervisorPids.length > 0);
    expect(withSpawned.length,
      `the census must have SEEN the successor, or "never two" is vacuous. ${o.timeline}`)
      .toBeGreaterThan(0);

    // The successor is a NEW generation, opened exactly once, and only after the retirement.
    expect(o.generationsOpened,
      `exactly one generation is opened — the successor’s. ${o.timeline}`).toBe(1);

    // **A repair actor DOES reach the lock here, and that is recorded rather than asserted
    // away.** The trace is `["repair_triage_passed", "repair_lock_held",
    // "repair_probe_failed_first"]`: the client's repair passed triage against the retiring
    // supervisor's present-pair/silent-endpoint state and took the election lock. It stops
    // there — M-3's second probe never confirms — so nothing is destroyed and no competing
    // successor is elected, which is what the population assertions above establish. **Why it
    // never confirms is NOT established by this arm** (see the scope section in the docstring):
    // the retirement removes the pair at +3,245 ms, inside M-3's 5,250 ms gap, so the second
    // probe most likely reads an absent pair and settles `endpoint_vanished` — which emits no
    // note, hence a trace ending at `..._first`. That reading accounts for every recorded
    // number but was not re-run with the settle status captured; it is inference, not a
    // measurement, and is marked as such.
    //
    // This is pinned so a future change that let the chain run to completion here would fail
    // this arm rather than pass it quietly.
    expect(o.repairTrace, `the repair must not advance past the first probe. ${o.timeline}`)
      .not.toContain('repair_probe_failed_second');
    expect(o.repairTrace, `no successor may be elected by REPAIR. ${o.timeline}`)
      .not.toContain('repair_successor_elected');
    expect(o.repairTrace, `and nothing may be terminated. ${o.timeline}`)
      .not.toContain('repair_tree_terminated');
  }, 300_000);

});
