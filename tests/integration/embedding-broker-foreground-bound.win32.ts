/**
 * CP-063 Stage B — B5 (b): the foreground bound under a background flood. CPU/q8, no GPU.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B B5).
 * Frozen by: §5 (*"a later foreground query is never stuck behind one long dispatch"*, the
 * reactive foreground reservation, the two caps), §5.2 (*"capacity numbers are Stage-B
 * outputs"* — queue depth, chunk size, the foreground-run bound), §4.5 (pre-dispatch expiry
 * against the supervisor-local `expiresAt`), §4.7 (the caller timeout table), §7.2b
 * (`tests/integration/embedding-broker-*`).
 *
 * **Amended for the B5 (b) remedy.** This file's first run produced the finding that changed
 * the budgets it measures against; the header below is corrected rather than left describing
 * the pre-remedy system. The claim that *"`timeoutFor` is BOTH the client's timer and the
 * budget the supervisor expires against"* is **no longer true for `background`**: it now
 * returns two numbers, and for that class they differ deliberately — the wire carries a
 * compute budget while the caller waits `BACKGROUND_CLIENT_WAIT_MS`. For `foreground` the two
 * remain one number, which is what lets a probe's latency be read against its own budget.
 *
 * ## What this establishes that the landed suite does not
 *
 * `embedding-broker-queue.test.ts` proves the caps and the reservation on the real
 * `BrokerQueue` at the production configuration — but in process, against a controlled clock,
 * with no worker. Every quantity there is an *ordering*. §5's obligation is about **time**: a
 * user's search must not be stuck behind a bulk drain. No arm anywhere measured a foreground
 * request's latency while background work occupied the worker, which is why the previous pass
 * recorded B5 (b) as *"not started"* rather than implying the ordering arms covered it.
 *
 * This drives the real chain — real `Supervisor`, real `BrokerQueue`, real
 * `BrokerWorkerHost`, real `worker.ts` child, real ORT, real model, real `BrokerClient`s over
 * the real transport — and records what the foreground caller actually waits.
 *
 * ## The instrument's own calibration comes FIRST, because the probe can fail on its own
 *
 * **Why probes are short — the reason changed with the remedy, and both are recorded.**
 * Before it, a `query` carried {@link EMBEDDING_QUERY_TIMEOUT_MS} = 200 ms against a measured
 * ~247 ms for a single 2,048-character item, so a long-text foreground query returned null
 * *against a completely idle worker*: the probe failed for its own cost and read as queue
 * delay. That hazard is gone — `foregroundBudgetMs('query', …)` is 14,600 ms — but the probes
 * stay at 64 characters (~25 ms at N=1) for a second reason that outlives it: the quantity
 * under measurement is the wait for someone else's in-flight chunk, and a probe whose own
 * inference is comparable to that wait cannot report it cleanly.
 *
 * The **idle baseline is still measured before any flood**, and it is now the discriminator in
 * the opposite direction. Every Flood B probe is expected to be *served*, so the baseline is
 * what stops "served in 15 ms" and "served after a 9-second chunk" from reading alike, and it
 * remains what makes a null attributable if one appears.
 *
 * ## Two floods, because two different variables can block a foreground request
 *
 * They are separated deliberately; a single flood conflates them and neither number survives.
 *
 * - **Flood A — queue DEPTH.** 32 background parents (the landed `QUEUE_GLOBAL_DEPTH_CAP`)
 *   across 4 connections (the landed `QUEUE_PER_CONNECTION_CAP` is 8). Short text, so the
 *   chunk in flight is cheap and what is being measured is whether 32 queued parents delay a
 *   foreground request at all. §5 says they must not: foreground is selected first between
 *   dispatches.
 * - **Flood B — chunk SIZE at §4.5's worst legal input.** Background parents of 128 items at
 *   2,048 characters. The supervisor dispatches `QUEUE_CHUNK_ITEMS` = 32 of them at a time,
 *   and B5 measured that unit at **~9,062 ms**. §5 permits no preemption *within* a dispatch
 *   (DD-20), so this is the head-of-line bound, and it is the quantity §5.2's chunk-size
 *   output actually rests on.
 *
 * **Item count, not text length, sets the budget.** `batchTimeoutMs(n, binding)` is a
 * function of `n` alone, so a 128-item background parent carries a long budget whichever text
 * it holds. That is what makes Flood A affordable: 32 parents that will not expire out of the
 * queue while the probes run, without 20 minutes of inference behind them.
 *
 * ## Gated by a marker FILE, announced, never a silent skip
 *
 * Same gate discipline as `embedding-broker-capacity.test.ts`, and for the same reason: the
 * runner strips the environment (`tests/isolation/supervisor.ts` builds the child environment
 * from `SAFE_INHERITED_ENV_KEYS`), so an env-var gate never arrives and the arm skips while
 * truthfully reporting `(unset)`. The marker carries the run id and is deleted on completion.
 *
 *     bun run test -- tests/integration/embedding-broker-foreground-bound.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { testInterpreterProof } from '../fixtures/broker-interpreter-fixture.js';
const INTERPRETER_PROOF = await testInterpreterProof();
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';

import {
  createWindowsChannelAdapter,
  createWindowsCustodyBackend,
} from '../../src/embedding/broker/adapter-win32.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import {
  BACKGROUND_CLIENT_WAIT_MS,
  QUEUE_CHUNK_ITEMS,
  QUEUE_FOREGROUND_RESERVATION,
  QUEUE_GLOBAL_DEPTH_CAP,
  QUEUE_PER_CONNECTION_CAP,
  batchTimeoutMs,
  chunkWorstMs,
  foregroundBudgetMs,
} from '../../src/embedding/broker/constants.js';
// The two scalar budgets are the INCUMBENT's, and they are imported from where they are
// declared rather than through the broker. `constants.ts` takes them as read-only imports and
// does not re-export them — `tsc` caught the mistaken route, which is the same instrument that
// caught B5-cpu's missed `client.ts` call site when a text sweep reported a clean negative.
import {
  EMBEDDING_DOCUMENT_TIMEOUT_MS,
  EMBEDDING_QUERY_TIMEOUT_MS,
} from '../../src/constants.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { formatProfileBinding } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { generateToken, type RequestKind } from '../../src/embedding/broker/protocol.js';
import { Supervisor, type SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
import { BrokerWorkerHost, type WorkerHostDiagnostic } from '../../src/embedding/broker/worker-host.js';
import { reconstructExpectedProfile } from '../fixtures/embedding-broker/client-process.js';
import { MODEL_CACHE_AVAILABLE, stageModelCacheInto } from '../fixtures/embedding-broker/worker-fixture.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';
import { privateParentPath } from '../fixtures/external-material.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';

const IS_WINDOWS = process.platform === 'win32';
const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const SRC = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');
const RAW_ROOT = privateParentPath('Artifacts_Agents', 'evidence', 'cp063', 'stage-b', 'raw', 'b5');

/** Present ⇒ run the measurement. Its contents are the run id. Removed on completion. */
const MARKER = join(RAW_ROOT, 'MEASURE-FG-NOW');
const MEASURE = existsSync(MARKER);
const RUNNABLE = IS_WINDOWS && MODEL_CACHE_AVAILABLE && MEASURE;
const RUN_ID = MEASURE
  ? (readFileSync(MARKER, 'utf8').trim() || `b5-fg-${Date.now()}`)
  : `b5-fg-${Date.now()}`;

const ROOT = join(
  process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.',
  'Temp', 'opencode', `cp063-b5-fg-${Date.now()}`,
);

const custody = createWindowsCustodyBackend();
const channel = createWindowsChannelAdapter();
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

const median = (values: readonly number[]): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * Deterministic, content-free filler of an exact character length.
 *
 * Distinct per seed so nothing downstream can serve a cached vector and make a later probe
 * look free — the failure that would silently collapse every latency this file reports. ASCII
 * only, so the character count the §4.5 bound is stated in matches the byte length.
 */
function filler(chars: number, seed: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  let out = `${seed} `;
  let x = 0;
  for (const c of seed) x = (x * 31 + c.charCodeAt(0)) % 1_000_003;
  while (out.length < chars) {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    const wordLength = 3 + (x % 8);
    let word = '';
    for (let i = 0; i < wordLength; i += 1) {
      x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
      word += alphabet[x % 26];
    }
    out += `${word} `;
  }
  return out.slice(0, chars);
}

/* ------------------------------------------------------------------------- */
/* The live rig — real supervisor, real queue, real worker, real model         */
/* ------------------------------------------------------------------------- */

interface LiveRig {
  readonly dir: string;
  readonly host: BrokerWorkerHost;
  readonly supervisor: Supervisor;
  readonly hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
  readonly supEvents: SupervisorDiagnostic[];
}

const openSockets: Socket[] = [];
const liveRigs: LiveRig[] = [];

interface LiveRigOptions {
  /** §5's reservation. `0` disables displacement — the documented negative control. */
  readonly foregroundReservation?: number;
  /** Injected chunk size, for the head-of-line lever. Defaults to the landed function. */
  readonly chunkItems?: (serviceClass: 'foreground' | 'background') => number;
}

/**
 * Compose `Supervisor` + `BrokerWorkerHost` over the REAL `worker.ts`.
 *
 * The only difference from `embedding-broker-lifecycle-process.test.ts`'s `makeRig` is the
 * worker entry: that file points the host at a protocol-speaking `.mjs` fixture because its
 * arms are about the supervisor's reaction to a worker that wedges or fails, which a real
 * model cannot be made to do on demand. Here the *inference cost is the measurement*, so the
 * fixture would measure the fixture.
 */
async function makeLiveRig(name: string, options: LiveRigOptions = {}): Promise<LiveRig> {
  const dir = makeRuntimeFolder(join(ROOT, name));
  mkdirSync(join(dir, 'run'), { recursive: true });

  const identity = await custody.readProcessIdentity(process.pid);
  expect(identity.ok, 'this process must be identity-readable').toBe(true);
  if (!identity.ok) throw new Error('unreachable');

  const hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  const host = new BrokerWorkerHost(
    {
      workerEntry: join(SRC, 'worker.ts'),
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: join(dir, 'run'),
      // The staged CPU/q8 closure this process's own `reconstructExpectedProfile` digests, so
      // the client's expected core and the worker's reported one are built from one closure.
      cacheRoot: getCurrentIsolationLayout().xdgCacheHome,
      executionProvider: 'cpu',
      environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      readyDeadlineMs: 180_000,
    },
    {
      custody,
      // The documented test seam: this process is not inside an outer job, and putting it in
      // one would arm kill-on-close on the test runner. The host emits
      // `outer_membership_unverified`, asserted below, so the skip can never read as a pass.
      outerTree: null,
      supervisorIdentity: identity.value,
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { hostEvents.push({ event, detail }); },
    },
  );

  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);

  const supEvents: SupervisorDiagnostic[] = [];
  const supervisor = new Supervisor(
    {
      runtimeDirectory: dir,
      endpoint,
      buildIdentity: 'sams-test',
      singletonScope: null,
      // Every value not named here is the LANDED one — `supervisor.ts:519-523` reads
      // `QUEUE_*` when the config overrides nothing, so this rig is the production queue.
      ...(options.foregroundReservation === undefined
        ? {}
        : { foregroundReservation: options.foregroundReservation }),
      ...(options.chunkItems === undefined ? {} : { chunkItems: options.chunkItems }),
    },
    {
      channel,
      worker: host,
      nowMs: () => Date.now(),
      diagnostic: (event) => { supEvents.push(event); },
    },
  );

  const started = await supervisor.start();
  expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);

  const rig: LiveRig = { dir, host, supervisor, hostEvents, supEvents };
  liveRigs.push(rig);
  return rig;
}

function makeClient(dir: string, seam: AvailabilitySeam): BrokerClient {
  return new BrokerClient(
    {
      runtimeDirectory: dir,
      // The REAL profile, rebuilt from the staged closure exactly as the worker builds its
      // side. §4.4 refuses any peer whose core is not exact-equal, so a wrong reconstruction
      // is a refusal and never a wrong vector.
      expectedProfile: reconstructExpectedProfile(PACKAGE_ROOT, getCurrentIsolationLayout().xdgCacheHome),
      embeddingMode: 'cpu_only',
      handshakeTimeoutMs: 30_000,
    },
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
      startTime: String(Date.now()),
    },
  );
}

async function teardown(rig: LiveRig): Promise<void> {
  try { await rig.supervisor.stop(); } catch { /* already stopped */ }
  try { await rig.host.stop(); } catch { /* already stopped */ }
}

/* ------------------------------------------------------------------------- */
/* The probe                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * The three foreground shapes, and the budget each carries.
 *
 * They exist as a *sweep* rather than a single probe because `timeoutFor` gives them budgets
 * an order apart, and the interesting quantity is **which of them survives a given flood**.
 * One probe would report a null and leave the threshold unlocated.
 */
const PROBE_KINDS: ReadonlyArray<{ kind: RequestKind; label: string }> = [
  { kind: 'query', label: 'query' },
  { kind: 'document', label: 'document' },
  { kind: 'document_batch', label: 'document_batch(1)' },
];

/**
 * The budget each probe actually carries, **derived through the same rule the client uses**.
 *
 * Every probe below is submitted `foreground`, so after the B5 (b) remedy its budget is
 * `foregroundBudgetMs` — base plus one chunk's worst-case duration — not the bare incumbent
 * scalar. Restating the scalars here would have reported budgets the client no longer uses and
 * made the served/expired column unreadable against them.
 */
const probeBudgetMs = (kind: RequestKind): number => foregroundBudgetMs(
  kind, 1, formatProfileBinding(reconstructExpectedProfile(PACKAGE_ROOT, getCurrentIsolationLayout().xdgCacheHome)),
);

interface ProbeResult {
  readonly phase: string;
  readonly label: string;
  readonly budgetMs: number;
  readonly ms: number;
  readonly served: boolean;
  /** The §4.6 wire reason, when the caller got nothing. `null` when it was served. */
  readonly reason: string | null;
}

/** 64 characters: ~25 ms at N=1 on CPU/q8, so the probe fits inside even the 200 ms budget. */
const PROBE_CHARS = 64;

async function probe(
  client: BrokerClient,
  updates: AvailabilityUpdate[],
  phase: string,
  seq: number,
): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (const p of PROBE_KINDS) {
    const before = updates.length;
    const t0 = Bun.nanoseconds();
    const vectors = await client.embed({
      kind: p.kind,
      texts: [filler(PROBE_CHARS, `fg ${phase} ${seq} ${p.label}`)],
      serviceClass: 'foreground',
    });
    const ms = (Bun.nanoseconds() - t0) / 1e6;
    const served = vectors[0] !== null && vectors[0] !== undefined;
    const fresh = updates.slice(before);
    out.push({
      phase,
      label: p.label,
      budgetMs: probeBudgetMs(p.kind),
      ms: Number(ms.toFixed(2)),
      served,
      reason: served ? null : (fresh[0]?.reason ?? 'none'),
    });
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Resident-set reader, for B5 (d)                                            */
/* ------------------------------------------------------------------------- */

/**
 * Working set of a process by pid, in bytes; `null` when the process is not there.
 *
 * **A separate process is the only honest reader here.** `process.memoryUsage.rss()` reports
 * *this* process, and B5 (d)'s subject is the WORKER — a different process, the one holding
 * the model. The null return is not a convenience: it is what makes the calibration below
 * able to fail, and an instrument that cannot report absence cannot be shown to report
 * presence.
 */
function rssOf(pid: number): number | null {
  const shell = join(
    process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = Bun.spawnSync([shell, '-NoProfile', '-Command',
    `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64`]);
  const n = Number(new TextDecoder().decode(r.stdout).trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Resident `bun` processes and their total working set — the ambient load at measurement. */
function ambientBunLoad(): { count: number; totalBytes: number } {
  const shell = join(
    process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = Bun.spawnSync([shell, '-NoProfile', '-Command',
    '$p = @(Get-Process bun -ErrorAction SilentlyContinue); '
    + '"{0} {1}" -f $p.Count, (($p | Measure-Object WorkingSet64 -Sum).Sum)']);
  const [count, total] = new TextDecoder().decode(r.stdout).trim().split(/\s+/u);
  return { count: Number(count) || 0, totalBytes: Number(total) || 0 };
}

/** The worker's pid, taken from the host's own `worker_spawned` diagnostic (`pid=NNNN`). */
function workerPidFrom(events: ReadonlyArray<{ event: WorkerHostDiagnostic; detail?: string }>): number | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (e.event !== 'worker_spawned') continue;
    const m = /pid=(\d+)/u.exec(e.detail ?? '');
    if (m !== null) return Number(m[1]);
  }
  return null;
}

/* ========================================================================= */
/* The arms                                                                   */
/* ========================================================================= */

describe('CP-063 B5 (b) — the foreground bound under a background flood, CPU/q8', () => {
  test('ANNOUNCES why the measurement did not run — never a silent skip', () => {
    if (!RUNNABLE) {
      process.stderr.write(
        `[cp063-b5-fg] measurement NOT run: windows=${IS_WINDOWS} `
        + `modelCache=${MODEL_CACHE_AVAILABLE} marker=${MEASURE ? 'present' : 'absent'} at ${MARKER}\n`);
    }
    expect(RUNNABLE).toBe(IS_WINDOWS && MODEL_CACHE_AVAILABLE && MEASURE);
  });

  test.skipIf(!RUNNABLE)(
    'measures foreground latency idle, under a depth-32 flood, and behind a full 32x2048 chunk',
    async () => {
      stageModelCacheInto(getCurrentIsolationLayout().xdgCacheHome);
      const rig = await makeLiveRig('flood');
      await rig.host.ensureStarted();
      expect(rig.host.state()).toBe('ready');
      expect(rig.hostEvents.map((e) => e.event)).toContain('outer_membership_unverified');

      const fgSeam = new AvailabilitySeam();
      const fgUpdates: AvailabilityUpdate[] = [];
      fgSeam.subscribe((u) => { fgUpdates.push(u); });
      const fg = makeClient(rig.dir, fgSeam);

      const results: ProbeResult[] = [];
      const backgroundMs: Record<string, number[]> = { floodA: [], floodB: [] };
      // Sampled per phase rather than into one array. B5 (b)'s remedy makes a foreground probe
      // WAIT for the in-flight chunk instead of expiring against it, so a Flood B probe now
      // takes seconds where it used to return null in milliseconds — long enough that the
      // flood could drain underneath the probe loop. A drained queue serves probes just as
      // fast and would prove nothing, so each phase's occupancy has to be attributable to that
      // phase. One pooled array cannot distinguish them.
      const occupancyA: number[] = [];
      const occupancyB: number[] = [];
      const occupancyBAfter: number[] = [];

      /* ---- PHASE 0: the idle baseline. Without it every null below is ambiguous. ---- */
      for (let i = 0; i < 3; i += 1) results.push(...await probe(fg, fgUpdates, 'idle', i));

      /* ---- PHASE 1: Flood A — the queue at its landed depth ------------------------ */
      //
      // 32 parents across 4 connections, because `QUEUE_PER_CONNECTION_CAP` is 8 and one
      // client cannot hold the whole depth — the cap exists precisely so it cannot.
      const bgSeams = Array.from({ length: 4 }, () => new AvailabilitySeam());
      const bgClients = bgSeams.map((s) => makeClient(rig.dir, s));
      const perConnection = QUEUE_GLOBAL_DEPTH_CAP / bgClients.length;
      expect(perConnection).toBe(QUEUE_PER_CONNECTION_CAP);

      const floodA = bgClients.flatMap((client, c) => Array.from({ length: perConnection }, async (_u, k) => {
        const t0 = Bun.nanoseconds();
        const vectors = await client.embed({
          kind: 'document_batch',
          // 128 items so the budget is the largest `batchTimeoutMs` yields; 64 characters so
          // the inference behind it is cheap. Budget is a function of ITEM COUNT alone, which
          // is what makes a genuinely full queue affordable here.
          texts: Array.from({ length: 128 }, (_v, i) => filler(64, `bgA c${c} k${k} i${i}`)),
          serviceClass: 'background',
        });
        backgroundMs.floodA.push(Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)));
        return vectors.filter((v) => v !== null).length;
      }));

      // Let admission happen, then sample occupancy while probing. `outstandingParentCount()`
      // is the supervisor's own accounting, so "the queue was full" is read rather than
      // assumed — a probe fired against a queue that had already drained would report the
      // idle number and look like a pass.
      await sleep(750);
      for (let i = 0; i < 6; i += 1) {
        occupancyA.push(rig.supervisor.outstandingParentCount());
        results.push(...await probe(fg, fgUpdates, 'floodA', i));
      }
      const floodAServed = await Promise.all(floodA);

      /* ---- PHASE 2: Flood B — one landed chunk at §4.5's worst legal input ---------- */
      //
      // 2 parents x 128 items x 2,048 characters. The supervisor dispatches
      // `QUEUE_CHUNK_ITEMS` at a time, so the unit in flight is 32 x 2,048 — B5 measured that
      // at ~9,062 ms, and DD-20 forbids preempting it. This is the head-of-line bound.
      const bgB = bgClients[0]!;
      // **FOUR parents, and the count is derived rather than chosen.** After the B5 (b) remedy
      // a foreground probe WAITS OUT roughly one in-flight chunk instead of expiring against
      // it, so `T` probe triples consume about `3T` chunks of flood. A parent is
      // `128 / QUEUE_CHUNK_ITEMS` = 4 chunks, so the flood outlasts the loop only while
      // `4 x parents > 3 x triples`. The first run of this remedy used two parents (8 chunks)
      // against 4 triples (12 probes), and the flood drained underneath the loop at occupancy
      // `[2,2,2,0]` — caught by the guard below rather than reported as a pass. 4 parents give
      // 16 chunks against 12 probes.
      //
      // The head-of-line quantity under measurement is the CHUNK, not the parent count, so
      // this changes what the flood outlasts and not what the arm measures. It also
      // strengthens the background claim: four parents each need ~36 s of their own inference
      // while the flood's wall clock is ~145 s, so "queueing is not charged" is shown with
      // 2.4x margin over the 59,600 ms budget rather than marginally.
      const FLOOD_B_PARENTS = 4;
      const floodB = Array.from({ length: FLOOD_B_PARENTS }, async (_u, k) => {
        const t0 = Bun.nanoseconds();
        const vectors = await bgB.embed({
          kind: 'document_batch',
          texts: Array.from({ length: 128 }, (_v, i) => filler(2_048, `bgB k${k} i${i}`)),
          serviceClass: 'background',
        });
        backgroundMs.floodB.push(Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)));
        return vectors.filter((v) => v !== null).length;
      });

      await sleep(1_500);
      for (let i = 0; i < 4; i += 1) {
        // Sampled at BOTH ends of every triple, and the loop breaks only on the opening
        // sample. That asymmetry is deliberate: a `break` on the closing sample would make
        // "the queue was occupied at every recorded probe" true by construction — the
        // vacuous-assertion shape, an assertion that could never have failed. The closing
        // sample is therefore recorded and asserted, so a flood that drains under the loop
        // fails the arm instead of being quietly excluded from it.
        const before = rig.supervisor.outstandingParentCount();
        if (before === 0) break;
        const triple = await probe(fg, fgUpdates, 'floodB', i);
        occupancyB.push(before);
        occupancyBAfter.push(rig.supervisor.outstandingParentCount());
        results.push(...triple);
      }
      const floodBServed = await Promise.all(floodB);

      /* ---- Discrimination -------------------------------------------------------- */
      //
      // The instrument must be shown to work before its floods mean anything. An idle probe
      // that was already failing would make every flood null unattributable — the exact
      // ambiguity the baseline exists to remove.
      const idle = results.filter((r) => r.phase === 'idle');
      expect(idle.length).toBe(3 * PROBE_KINDS.length);
      expect(
        idle.every((r) => r.served),
        `every idle probe must be served or the floods prove nothing: `
        + `${JSON.stringify(idle)}`,
      ).toBe(true);

      // The queue really did fill. Read from the supervisor, not inferred from the count of
      // requests this test issued: a request refused at admission never occupies anything.
      expect(Math.max(...occupancyA)).toBeGreaterThan(QUEUE_GLOBAL_DEPTH_CAP / 2);

      // Background work made progress rather than being starved by the foreground probes —
      // §5's anti-starvation obligation, in the direction nobody usually checks.
      expect(floodAServed.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);

      /* ---- THE B5 (b) REMEDY, measured through the real chain --------------------- */
      //
      // **Both background parents complete.** Before the remedy they returned ZERO vectors,
      // both at 59,621 ms — their own `batchTimeoutMs(128)` budget of 59,600, spent on each
      // other's queueing while each needed only ~38 s of its own inference. `remainingBudgetMs`
      // is now a compute budget the supervisor charges dispatch time against, so neither is
      // billed for waiting.
      expect(
        floodBServed,
        'every background parent must return every vector: none now expires at its own 59,600 ms '
        + `budget having spent it queueing (got ${JSON.stringify(floodBServed)})`,
      ).toEqual(Array.from({ length: FLOOD_B_PARENTS }, () => 128));

      // **Foreground is SERVED behind the in-flight chunk rather than expired against it.**
      // Before the remedy every Flood B probe was null with its latency pinned to its own
      // budget (203 ≈ 200, 2,004 ≈ 2,000, 2,454 ≈ 2,450) — §4.5 pre-dispatch expiries. The
      // budget now includes one chunk's worst case, so the caller waits for the chunk instead.
      const fgB = results.filter((r) => r.phase === 'floodB');
      // The sweep has to be big enough to mean something. The loop is self-terminating, so
      // without this a run whose flood drained immediately would record one triple, pass every
      // assertion below, and report a foreground bound measured against an idle worker.
      expect(
        occupancyB.length,
        `too few Flood B triples landed while the flood was in flight: ${JSON.stringify(occupancyB)}`,
      ).toBeGreaterThanOrEqual(3);
      expect(fgB.length).toBe(occupancyB.length * PROBE_KINDS.length);
      expect(
        fgB.every((r) => r.served),
        `every foreground probe must be served behind the chunk: ${JSON.stringify(fgB)}`,
      ).toBe(true);

      // DISCRIMINATION: the flood was genuinely in flight for the whole of every recorded
      // triple. A probe served in 15 ms against a queue that had already drained satisfies the
      // assertion above and establishes nothing — and the remedy makes that a live risk,
      // because a probe that used to return null in 200 ms now waits seconds for the chunk,
      // long enough for the flood to finish underneath the loop. That is not hypothetical: the
      // first run of this remedy did exactly that, `[2,2,2,0]`, and this pair is what caught it.
      //
      // The CLOSING sample is the one that can fail — the loop breaks on the opening one, so
      // asserting only that would be true by construction.
      expect(
        Math.min(...occupancyBAfter),
        `the Flood B queue must still be occupied when each triple ENDS: `
        + `before=${JSON.stringify(occupancyB)} after=${JSON.stringify(occupancyBAfter)}`,
      ).toBeGreaterThan(0);

      const artifact = {
        schema: 'cp063.b5.foreground-bound/1',
        runId: RUN_ID,
        binding: 'cpu/q8',
        finishedAt: new Date().toISOString(),
        landed: {
          globalDepthCap: QUEUE_GLOBAL_DEPTH_CAP,
          perConnectionCap: QUEUE_PER_CONNECTION_CAP,
          foregroundReservation: QUEUE_FOREGROUND_RESERVATION,
          chunkItems: QUEUE_CHUNK_ITEMS,
          // The FOREGROUND budgets these probes actually carry after the B5 (b) remedy, and
          // the bare incumbent scalars they are built from, so the artefact carries both the
          // number in force and the number it replaced rather than leaving a reader to guess
          // which one a latency should be read against.
          chunkWorstMs: chunkWorstMs(formatProfileBinding(reconstructExpectedProfile(PACKAGE_ROOT, getCurrentIsolationLayout().xdgCacheHome))),
          queryBudgetMs: probeBudgetMs('query'),
          documentBudgetMs: probeBudgetMs('document'),
          documentBatch1BudgetMs: probeBudgetMs('document_batch'),
          preRemedyScalars: {
            queryBudgetMs: EMBEDDING_QUERY_TIMEOUT_MS,
            documentBudgetMs: EMBEDDING_DOCUMENT_TIMEOUT_MS,
            documentBatch1BudgetMs: batchTimeoutMs(
              1, formatProfileBinding(reconstructExpectedProfile(PACKAGE_ROOT, getCurrentIsolationLayout().xdgCacheHome)),
            ),
          },
          backgroundComputeBudget128Ms: batchTimeoutMs(
            128, formatProfileBinding(reconstructExpectedProfile(PACKAGE_ROOT, getCurrentIsolationLayout().xdgCacheHome)),
          ),
          backgroundClientWaitMs: BACKGROUND_CLIENT_WAIT_MS,
        },
        occupancySamples: {
          floodA: occupancyA,
          floodB: { before: occupancyB, after: occupancyBAfter },
        },
        floodBParents: FLOOD_B_PARENTS,
        probes: results,
        foregroundByPhase: Object.fromEntries(
          ['idle', 'floodA', 'floodB'].map((phase) => [phase, Object.fromEntries(
            PROBE_KINDS.map((p) => {
              const rows = results.filter((r) => r.phase === phase && r.label === p.label);
              return [p.label, {
                medianMs: median(rows.map((r) => r.ms)),
                maxMs: rows.length === 0 ? null : Math.max(...rows.map((r) => r.ms)),
                served: rows.filter((r) => r.served).length,
                of: rows.length,
                reasons: [...new Set(rows.map((r) => r.reason).filter((r) => r !== null))],
              }];
            }),
          )]),
        ),
        background: {
          floodA: {
            parents: backgroundMs.floodA.length,
            medianMs: median(backgroundMs.floodA),
            maxMs: backgroundMs.floodA.length === 0 ? null : Math.max(...backgroundMs.floodA),
            vectorsServed: floodAServed.reduce((a, b) => a + b, 0),
          },
          floodB: {
            parents: backgroundMs.floodB.length,
            medianMs: median(backgroundMs.floodB),
            maxMs: backgroundMs.floodB.length === 0 ? null : Math.max(...backgroundMs.floodB),
            vectorsServed: floodBServed.reduce((a, b) => a + b, 0),
          },
        },
      };
      const outDir = join(RAW_ROOT, RUN_ID);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'foreground-bound.json'), `${JSON.stringify(artifact, null, 2)}\n`);
      process.stderr.write(`[cp063-b5-fg] wrote ${join(outDir, 'foreground-bound.json')}\n`);

      await fg.close();
      for (const c of bgClients) await c.close();
      await teardown(rig);
      rmSync(MARKER, { force: true });
    },
    1_800_000,
  );

  /**
   * **The class negative.** One field changes: the identical probe is submitted as
   * `background` while a flood is queued.
   *
   * Without it the measurement above is satisfied by a queue that is simply fast — "the
   * foreground probe returned quickly" and "nothing was in the way" are the same observation
   * until a same-shaped request that is NOT foreground is shown to wait. This is the
   * strongest negative available and it needs no seam at all: `serviceClass` is a wire field
   * the caller sets (§4.5), so the two runs differ by one byte of intent.
   */
  test.skipIf(!RUNNABLE)('NEGATIVE — the same probe as `background` waits behind the flood', async () => {
    stageModelCacheInto(getCurrentIsolationLayout().xdgCacheHome);
    const rig = await makeLiveRig('class-negative');
    await rig.host.ensureStarted();

    const seam = new AvailabilitySeam();
    const updates: AvailabilityUpdate[] = [];
    seam.subscribe((u) => { updates.push(u); });
    const client = makeClient(rig.dir, seam);
    const bgClients = Array.from({ length: 3 }, () => makeClient(rig.dir, new AvailabilitySeam()));

    // **The flood is SHORT text, and that is what makes this arm discriminate at all.**
    // A first draft flooded with 2,048-character parents. Both probes then carried the same
    // `batchTimeoutMs(1)` budget, both expired at it, and the two latencies came out equal to
    // within scheduling noise — an arm whose comparison could not distinguish the classes it
    // is named for. With a cheap chunk in flight the foreground probe waits only for that
    // chunk and is served, while the background probe joins the TAIL of a deque holding the
    // whole drain and expires. The observable is then SERVED-vs-REFUSED, not a margin.
    //
    // The flood is on DIFFERENT connections, so the per-connection cap cannot be what delays
    // the probe — the fact under test is class, not occupancy of the prober's own slot.
    const flood = bgClients.flatMap((c, ci) => Array.from({ length: 8 }, (_u, k) => c.embed({
      kind: 'document_batch',
      texts: Array.from({ length: 128 }, (_v, i) => filler(64, `cn c${ci} k${k} i${i}`)),
      serviceClass: 'background',
    })));
    await sleep(750);
    const occupancy = rig.supervisor.outstandingParentCount();
    expect(occupancy, 'background work must actually be queued').toBeGreaterThan(1);

    const text = filler(PROBE_CHARS, 'class-negative probe');
    const beforeFg = updates.length;
    const t0 = Bun.nanoseconds();
    const asForeground = await client.embed({ kind: 'document_batch', texts: [text], serviceClass: 'foreground' });
    const fgMs = (Bun.nanoseconds() - t0) / 1e6;
    const fgReasons = updates.slice(beforeFg).map((u) => u.reason);

    const beforeBg = updates.length;
    const t1 = Bun.nanoseconds();
    const asBackground = await client.embed({ kind: 'document_batch', texts: [text], serviceClass: 'background' });
    const bgMs = (Bun.nanoseconds() - t1) / 1e6;
    const bgReasons = updates.slice(beforeBg).map((u) => u.reason);

    process.stderr.write(
      `[cp063-b5-fg] class negative (occupancy ${occupancy}): `
      + `foreground ${fgMs.toFixed(1)} ms served=${asForeground[0] !== null} ${JSON.stringify(fgReasons)} | `
      + `background ${bgMs.toFixed(1)} ms served=${asBackground[0] !== null} ${JSON.stringify(bgReasons)}\n`);

    // The identical request, one wire field apart. Foreground is selected ahead of a deque
    // that already holds work; background joins its tail.
    expect(asForeground[0], 'the foreground form must be served').not.toBeNull();
    expect(fgMs).toBeLessThan(bgMs);

    await Promise.allSettled(flood);
    await client.close();
    for (const c of bgClients) await c.close();
    await teardown(rig);
  }, 1_800_000);

  /**
   * **The reservation negative, and it refuses rather than waits.**
   *
   * §5 names the failure the reservation exists to prevent: *"a background bulk drain [fills]
   * the queue so that a user's foreground search is refused with `queue_full` **before the
   * selection rule ever engages**"*. So with the reservation disabled the foreground request
   * is not delayed — it is **refused**, and the discriminator is therefore the §4.6 REASON,
   * not the latency and not the null. Both configurations can produce a null; only one
   * produces `queue_full`.
   *
   * `foregroundReservation: 0` is `SupervisorConfig`'s own documented control (`queue.ts`:
   * *"**`0` disables displacement entirely**, which is §9.1 item 17's required negative
   * control"*), not a seam added to make this convenient — a source-level "disable the
   * reservation" switch would be a production path that must never be taken.
   */
  /**
   * **B5 (d) — *"additional clients add no model-sized allocation"* (§6 item 9).**
   *
   * The claim needs the real model loaded, because it is a comparison AGAINST the model's
   * footprint and that number cannot be stated without loading it. So the footprint is
   * measured and reported rather than cited, and "≪" becomes an arithmetic fact.
   *
   * ## What each number is, and which one is a bound rather than a reading
   *
   * - **Worker RSS** is a clean reading. The worker is a separate process, it holds the
   *   model, and clients never reach it — they speak to the supervisor. If a client added
   *   model-sized allocation anywhere, this is where it would appear.
   * - **Supervisor RSS is reported as an UPPER BOUND, and that is stated rather than
   *   glossed.** This rig composes the supervisor in process, so `process.memoryUsage.rss()`
   *   covers the test runner, the supervisor, *and the four client objects themselves*. Any
   *   growth it shows therefore over-counts the supervisor's own. That is the safe direction:
   *   a bound comfortably below the model footprint establishes the claim a fortiori, and a
   *   spawned supervisor would be a larger construction to make a number that can only get
   *   smaller.
   *
   * ## The reader is calibrated before it is trusted
   *
   * `rssOf` returns `null` for an absent process. An instrument that silently returned `null`
   * or `0` for every pid would make "the worker did not grow" true by construction — the
   * vacuous-assertion failure class exactly. So it is passed a live pid (this process, whose
   * answer must be plausible) and a pid that cannot exist, and required to answer differently.
   */
  test.skipIf(!RUNNABLE)('B5 (d) — 1 vs 4 clients add no model-sized allocation', async () => {
    // CALIBRATION FIRST. A confusable negative, not an obviously-absent one: a real pid-shaped
    // value that is not a live process.
    const selfRss = rssOf(process.pid);
    expect(selfRss, 'the reader must report a live process').not.toBeNull();
    expect(selfRss!).toBeGreaterThan(10 * 1024 * 1024);
    expect(rssOf(0x7ffffff0), 'the reader must report an absent process as absent').toBeNull();

    stageModelCacheInto(getCurrentIsolationLayout().xdgCacheHome);
    const rig = await makeLiveRig('rss');
    await rig.host.ensureStarted();
    expect(rig.host.state()).toBe('ready');

    const workerPid = workerPidFrom(rig.hostEvents);
    expect(workerPid, 'the host must have recorded the worker pid').not.toBeNull();

    // The footprint at READY: model loaded, no client has ever connected. This is the number
    // every later delta is measured against.
    const footprintAtReady = rssOf(workerPid!);
    expect(footprintAtReady, 'the worker must be readable at READY').not.toBeNull();

    const ambientBefore = ambientBunLoad();

    const sample = async (): Promise<{ worker: number; supervisorBound: number }> => {
      await sleep(400);
      return { worker: rssOf(workerPid!) ?? -1, supervisorBound: process.memoryUsage.rss() };
    };

    // A connected client is one that has actually spoken: `BrokerClient` connects on its
    // first request, so a constructed-but-unused client is not a connection and would make
    // this arm compare one client against one client.
    const clients: BrokerClient[] = [];
    const connect1 = async (tag: string): Promise<void> => {
      const c = makeClient(rig.dir, new AvailabilitySeam());
      const v = await c.embed({
        kind: 'document', texts: [filler(PROBE_CHARS, `rss ${tag}`)], serviceClass: 'foreground',
      });
      expect(v[0], `client ${tag} must actually be served, or it is not connected`).not.toBeNull();
      clients.push(c);
    };

    await connect1('c1');
    expect(rig.supervisor.admittedConnectionCount()).toBe(1);
    const one = [await sample(), await sample(), await sample()];

    await connect1('c2');
    await connect1('c3');
    await connect1('c4');
    expect(rig.supervisor.admittedConnectionCount(), 'four connections must be admitted').toBe(4);
    const four = [await sample(), await sample(), await sample()];

    const ambientAfter = ambientBunLoad();
    const medWorker1 = median(one.map((s) => s.worker));
    const medWorker4 = median(four.map((s) => s.worker));
    const medSup1 = median(one.map((s) => s.supervisorBound));
    const medSup4 = median(four.map((s) => s.supervisorBound));
    const mb = (n: number): number => Number((n / (1024 * 1024)).toFixed(2));

    const artifact = {
      schema: 'cp063.b5.client-residency/1',
      runId: RUN_ID,
      binding: 'cpu/q8',
      finishedAt: new Date().toISOString(),
      workerPid,
      workerFootprintAtReadyMb: mb(footprintAtReady!),
      workerMb: { oneClient: mb(medWorker1), fourClients: mb(medWorker4), deltaMb: mb(medWorker4 - medWorker1) },
      supervisorBoundMb: {
        oneClient: mb(medSup1), fourClients: mb(medSup4), deltaMb: mb(medSup4 - medSup1),
        note: 'in-process rig: covers runner + supervisor + the client objects. An UPPER BOUND.',
      },
      perAdditionalClientBoundMb: mb((medSup4 - medSup1) / 3),
      ambient: { before: ambientBefore, after: ambientAfter },
      rawSamples: { oneClient: one, fourClients: four },
    };
    const outDir = join(RAW_ROOT, RUN_ID);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'client-residency.json'), `${JSON.stringify(artifact, null, 2)}\n`);
    process.stderr.write(
      `[cp063-b5-fg] footprint@READY ${mb(footprintAtReady!)} MB | worker 1c ${mb(medWorker1)} -> 4c `
      + `${mb(medWorker4)} MB | supervisor bound 1c ${mb(medSup1)} -> 4c ${mb(medSup4)} MB `
      + `(${mb((medSup4 - medSup1) / 3)} MB per extra client, upper bound)\n`);

    // The claim, as arithmetic against the measured footprint rather than an adjective.
    // Three additional clients must not add anything approaching one model.
    expect(medWorker4 - medWorker1).toBeLessThan(footprintAtReady! / 4);
    expect(medSup4 - medSup1).toBeLessThan(footprintAtReady! / 4);

    for (const c of clients) await c.close();
    await teardown(rig);
  }, 1_800_000);

  test.skipIf(!RUNNABLE)('NEGATIVE — with the reservation disabled the foreground request is REFUSED', async () => {
    /**
     * One construction, run twice, one config value apart.
     *
     * **The pair is the point.** `queue_full` at a full queue is producible by ANY full queue,
     * whatever the reservation is set to, so the disabled run alone establishes nothing. What
     * discriminates is that the identical fill at the LANDED reservation does not refuse —
     * the foreground admission displaces the background tail instead.
     */
    const runAt = async (name: string, reservation: number): Promise<{
      atCap: number; served: boolean; reasons: string[]; ms: number;
    }> => {
      const rig = await makeLiveRig(name, { foregroundReservation: reservation });
      await rig.host.ensureStarted();

      const seam = new AvailabilitySeam();
      const updates: AvailabilityUpdate[] = [];
      seam.subscribe((u) => { updates.push(u); });
      const fg = makeClient(rig.dir, seam);

      // Short text: this arm needs DEPTH, not expensive chunks. 128 items per parent keeps
      // `batchTimeoutMs` budgets long enough that nothing expires out of the queue while the
      // probe is fired, which is what would otherwise empty the queue under the measurement.
      const bgClients = Array.from({ length: 4 }, () => makeClient(rig.dir, new AvailabilitySeam()));
      const flood = bgClients.flatMap((client, c) =>
        Array.from({ length: QUEUE_PER_CONNECTION_CAP }, (_u, k) => client.embed({
          kind: 'document_batch',
          texts: Array.from({ length: 128 }, (_v, i) => filler(64, `rz${reservation} c${c} k${k} i${i}`)),
          serviceClass: 'background',
        })));

      // Wait on the supervisor's OWN accounting. Sleeping a fixed interval and hoping would
      // let a `queue_full` that never happened read as a failure of the arm, and one that did
      // read as luck.
      const deadline = Date.now() + 120_000;
      while (rig.supervisor.outstandingParentCount() < QUEUE_GLOBAL_DEPTH_CAP && Date.now() < deadline) {
        await sleep(10);
      }
      const atCap = rig.supervisor.outstandingParentCount();

      const before = updates.length;
      const t0 = Bun.nanoseconds();
      const vectors = await fg.embed({
        kind: 'document_batch',
        texts: [filler(PROBE_CHARS, `reservation-${reservation} probe`)],
        serviceClass: 'foreground',
      });
      const ms = (Bun.nanoseconds() - t0) / 1e6;
      const reasons = updates.slice(before).map((u) => u.reason);

      await Promise.allSettled(flood);
      await fg.close();
      for (const c of bgClients) await c.close();
      await teardown(rig);
      return { atCap, served: vectors[0] !== null && vectors[0] !== undefined, reasons, ms };
    };

    stageModelCacheInto(getCurrentIsolationLayout().xdgCacheHome);
    const disabled = await runAt('reservation-zero', 0);
    const landed = await runAt('reservation-landed', QUEUE_FOREGROUND_RESERVATION);

    process.stderr.write(
      `[cp063-b5-fg] reservation=0 atCap=${disabled.atCap} served=${disabled.served} `
      + `${disabled.ms.toFixed(1)} ms ${JSON.stringify(disabled.reasons)} | `
      + `reservation=${QUEUE_FOREGROUND_RESERVATION} atCap=${landed.atCap} served=${landed.served} `
      + `${landed.ms.toFixed(1)} ms ${JSON.stringify(landed.reasons)}\n`);

    // Both runs must have genuinely filled the queue, or neither result is about admission.
    expect(disabled.atCap, 'the disabled run must reach the cap').toBe(QUEUE_GLOBAL_DEPTH_CAP);
    expect(landed.atCap, 'the landed run must reach the same cap').toBe(QUEUE_GLOBAL_DEPTH_CAP);

    // §5's named failure: refused BEFORE the selection rule ever engages.
    expect(disabled.served).toBe(false);
    expect(
      disabled.reasons,
      'a disabled reservation REFUSES at admission; it does not queue the request',
    ).toContain('queue_full');

    // CONTROL, and the whole discrimination: the same fill at the landed reservation admits.
    expect(
      landed.reasons,
      'the landed reservation must displace a background tail rather than refuse',
    ).not.toContain('queue_full');
  }, 1_800_000);
});
