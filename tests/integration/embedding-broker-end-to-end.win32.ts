/**
 * CP-063 Stage A — the §4.3 auto-start chain, driven end to end by a REAL client process
 * against a REAL spawned `supervisor-main.ts` and the REAL model.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 38, Stage-A pass 14).
 * Frozen by: §4.3 (discovery, auto-start, the concurrent-start race), §4.7 (the bounded wait
 * for a starting supervisor), §4.8 (lifecycle), §4.11.1a (custody topology), §13.3 row 9.
 *
 * ## Why this is a new file rather than arms in `embedding-broker-lifecycle-process.test.ts`
 *
 * That file's header declares its scope precisely, and this work is outside it in all three
 * of the ways that matter:
 *
 * 1. It drives {@link runSupervisor} **in process**, with `outerTree: null` — the documented
 *    seam — because putting the test runner in a job armed with kill-on-close would terminate
 *    the runner (pass 9's hazard). So worker-in-**outer**-job membership is visibly *skipped*
 *    there, via `outer_membership_unverified`. Here the supervisor is a separate process that
 *    genuinely lives in the outer job, and membership is asserted rather than skipped.
 * 2. Its worker is a fixture that speaks the protocol and loads no ORT — correct for arms
 *    about the supervisor's *reaction* to a worker, and structurally unable to carry a
 *    bitwise oracle. Here the worker is the real `worker.ts` with the real model.
 * 3. Its supervisor is composed by the test. Here the supervisor is `supervisor-main.ts`
 *    spawned through `election.ts` → `launch.ts` → `spawnCustodiedSupervisor`, which **no
 *    test had ever driven** before this file (evidence §28.7).
 *
 * These arms are also slow (a real model load per supervisor) and their failures should stay
 * separable from that file's 17.
 *
 * ## What a spawned supervisor can and cannot tell you — read this before diagnosing
 *
 * `spawnSuspended` passes a zeroed `STARTUPINFOW` with `bInheritHandles = 0`
 * (`ffi-win32.ts:288-304`), so **the supervisor inherits no stdio at all** and its stderr goes
 * nowhere. Neither its diagnostics nor its worker's are reachable from here. The observable
 * surface is exactly: the client's own availability events, the `R` records, custody
 * membership and liveness, and the vector itself. That is enough for these arms and it is
 * recorded because a successor will otherwise spend a pass looking for a log that cannot
 * exist. Queued for Rev 39.
 *
 * ## Isolation
 *
 * The client child runs under `buildCurrentIsolatedChildEnvironment()` (convention 1). The
 * supervisor it elects does **not** — deliberately: `buildBrokerLaunchSpec` builds the
 * production six-key allowlist and fixes `XDG_CACHE_HOME` from `--cache-root`
 * (`launch.ts:313`, allowlist `:55`). **That path had never carried a real ORT worker**, so
 * these arms are the first evidence that the production environment can host one.
 *
 *   bun run test -- tests/integration/embedding-broker-end-to-end.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createWindowsCustodyBackend,
} from '../../src/embedding/broker/adapter-win32.js';
import {
  readEndpoint,
  readGenerations,
  readToken,
} from '../../src/embedding/broker/failure-record.js';
import { createElectionLiveness, elect, type ElectionLock } from '../../src/embedding/broker/election.js';
import { PROTOCOL_VERSION } from '../../src/embedding/broker/protocol.js';
import {
  buildSupervisorArgv,
  parseSupervisorArguments,
} from '../../src/embedding/broker/supervisor.js';
import {
  SUPERVISOR_IDLE_SHUTDOWN_MAX_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MIN_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MS,
  WORKER_MODELS_ROOT_FLAG,
} from '../../src/embedding/broker/constants.js';
import { createCustodyTreeOps } from '../../src/embedding/broker/monitor.js';
import { buildCases, type CorpusCase } from '../fixtures/embedding-broker/corpus.js';
import {
  MODEL_CACHE_AVAILABLE,
  modelArtifactBaseIn,
  sourceClosureDigests,
  stageModelCacheInto,
  stageModelClosureInto,
} from '../fixtures/embedding-broker/worker-fixture.js';
import type { ClientJob, ClientResult } from '../fixtures/embedding-broker/client-process.js';
import {
  assertPathInsideIsolationRoot,
  buildCurrentIsolatedChildEnvironment,
  getCurrentIsolationLayout,
} from '../isolation/harness.js';
import { privateParentPath } from '../fixtures/external-material.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';

const IS_WINDOWS = process.platform === 'win32';
const RUN_ID = `e2e-${Date.now()}`;
const ROOT = join(
  process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.',
  'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`,
);

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const SRC = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');
const SUPERVISOR_ENTRY = join(SRC, 'supervisor-main.ts');
const WORKER_ENTRY = join(SRC, 'worker.ts');
const CLIENT_ENTRY = join(PACKAGE_ROOT, 'tests', 'fixtures', 'embedding-broker', 'client-process.ts');

const EVIDENCE = privateParentPath('Artifacts_Agents', 'evidence', 'cp063');
/** The CPU/q8 oracle A1 is measured against — the profile Stage A actually runs. */
const REF_A = join(EVIDENCE, 'stage-a', 'refs', 'selfcal-cpu-q8-A.json');
/**
 * The WebGPU/fp16 oracle: same corpus, different profile. The confusable negative.
 *
 * **Regenerated at the current tree, and the move is what makes §13.5.1 clause 1 true as
 * worded.** That clause names the oracle a *"same-version in-process provider at both
 * bindings"*. The CPU/q8 half always was one; this half pointed at
 * `stage-0/raw/filter2/selfcal-A.json`, produced at baseline `a800e26f` by a **raw
 * `@huggingface/transformers` pipeline** — neither the provider nor this tree. (Fresh B-1.)
 *
 * **The substitution is a no-op in vectors, which is the result rather than an excuse.**
 * `stage-b/harness/b1/selfcal-fp16.ts` regenerated it through `NomicEmbeddingProvider('webgpu')`
 * twice in separate processes: A≡B, A≡Stage-0 and B≡Stage-0 all **bitwise**, 22/22 scalar and
 * 4/4 batch. So the clause was false as *worded* while the measurement it governed was never
 * wrong. The comparator's own confusable negative — the CPU/q8 reference — differs on 22/22
 * scalar and 4/4 batch, so those three equalities are discriminating results and not a
 * comparator that returns "equal".
 */
const REF_FP16 = join(EVIDENCE, 'stage-b', 'refs', 'selfcal-fp16-A.json');

interface ScalarRef { vec?: string; dims?: number }
interface RefFile { corpus: { fingerprint: string }; scalar: Record<string, ScalarRef> }
const readRef = (p: string): RefFile => JSON.parse(readFileSync(p, 'utf8')) as RefFile;

const REFS_PRESENT = existsSync(REF_A) && existsSync(REF_FP16);
const RUNNABLE = IS_WINDOWS && MODEL_CACHE_AVAILABLE && REFS_PRESENT;

/**
 * GPU arms are **opt-in and off by default**, and the default is the important half.
 *
 * A WebGPU/fp16 worker loads a 137 MB model onto the device. Running that in every suite
 * invocation would make an ordinary `bun run test` contend for VRAM with whatever else holds
 * the GPU — on this host, the user's own sessions — so the standing Stage-B condition is that
 * GPU arms are **serial, VRAM-gated, and run only in an idle window**. `CP063_GPU=1` is the
 * operator saying that window is open.
 *
 * It is a gate on the ENVIRONMENT, never on the assertion: when the arm does run, it fails on
 * a wrong vector exactly as the CPU arms do. Skipping is visible in the runner's output as a
 * skip, not as a pass.
 */
const GPU_REQUESTED = process.env.CP063_GPU === '1';

/** §Stage-B protocol: refuse a model-loading spawn below this much free device memory. */
const VRAM_GATE_MIB = 4_736;

/**
 * Free device memory in MiB, or `null` when it cannot be measured.
 *
 * `null` is NOT collapsed into a number. A gate that read an unmeasurable device as `0` would
 * refuse every run, and one that read it as `Infinity` would spawn into an unknown device —
 * the arm distinguishes the two and says which happened.
 */
type VramReading = { readonly mib: number } | { readonly unmeasurable: string };

/**
 * Free device memory, or a **reason** it could not be read.
 *
 * **A reason, not `null`, and the distinction is what this function is for.** `nvidia-smi`
 * answers from an ordinary shell and used **not** to answer inside the isolated test child —
 * under a bare name and under the absolute `System32` path alike.
 *
 * ## The cause is now established, and it was neither of the two guesses
 *
 * The child's environment omitted **both** `ProgramFiles` and `ProgramW6432`, and NVML's init
 * requires at least one of them. The binary launched and ran; it failed *inside* NVML,
 * reporting `Failed to initialize NVML: Unknown Error` on stdout with **exit 255 and empty
 * stderr** — which is why it read as a launch failure and drew two wrong guesses (name
 * resolution, then PATH). Settled by bisection in both directions: adding either key to the
 * isolated set flips 255 -> 0, and removing **both** from a full environment reproduces 255.
 * 22 other candidates, `DriverData` included, changed nothing. Both keys are now in
 * `SAFE_INHERITED_ENV_KEYS`, so this function answers in the child.
 *
 * ## Why an unmeasurable device now FAILS the arm, reversing the previous stance
 *
 * This used to record the failure and proceed on the operator's `CP063_GPU=1` authority, on
 * the reasoning that failing closed on *"an instrument that cannot run here"* costs more than
 * it adds. That reasoning was sound while the instrument genuinely could not run here. It no
 * longer holds: the instrument works, so an unreadable device is an anomaly rather than an
 * expected limitation of the harness.
 *
 * And the clause it serves is a **universal** — §13.5.1: *"every GPU arm … its immediately
 * preceding measurement establishes >= 4,736 MiB free"* (Fresh B-2, which found this arm was
 * the one exception). A universal cannot be satisfied by a spawn that took no measurement, so
 * proceeding without one would leave the clause unmet in exactly the place it was raised.
 * Absence is not "enough free".
 */
function readFreeVram(): VramReading {
  const attempts: string[] = [];
  const candidates = [
    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
    'nvidia-smi.exe',
    'nvidia-smi',
  ];
  for (const exe of candidates) {
    try {
      const out = Bun.spawnSync([exe, '--query-gpu=memory.free', '--format=csv,noheader,nounits']);
      const stdout = new TextDecoder().decode(out.stdout).trim();
      const stderr = new TextDecoder().decode(out.stderr).trim();
      if (out.exitCode !== 0) {
        attempts.push(`${exe}: exit=${String(out.exitCode)} stderr=${JSON.stringify(stderr.slice(0, 120))}`);
        continue;
      }
      const first = stdout.split(/\r?\n/)[0] ?? '';
      const n = Number(first.trim());
      if (Number.isFinite(n)) return { mib: n };
      attempts.push(`${exe}: unparseable stdout=${JSON.stringify(stdout.slice(0, 120))}`);
    } catch (e) {
      attempts.push(`${exe}: threw ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    }
  }
  return { unmeasurable: attempts.join(' | ') };
}

/**
 * Append one line to the durable GPU gate log, and echo it.
 *
 * **Why a file rather than only an assertion.** §13.5.1 clause 3 is about *ordering* — the
 * measurement must immediately precede the spawn — and an assertion that passes leaves no
 * evidence of when it was taken. The line is timestamped and kept beside the other Stage-B GPU
 * evidence, so the clause can be checked after the fact instead of taken on trust.
 *
 * **Opt-in, so an ordinary suite run writes nothing.** Only a `CP063_GPU=1` run reaches it,
 * which is the same operator authority that lets the arm run at all. A failure to write is
 * swallowed deliberately: losing the log must not turn a GPU measurement into a red test.
 */
function gateLog(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}\n`;
  process.stderr.write(`[gate] ${line}\n`);
  if (!GPU_REQUESTED) return;
  try {
    const dir = join(EVIDENCE, 'stage-b', 'raw', 'e2e-gpu-gate');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'gate.log'), stamped);
  } catch { /* the log is evidence, not a gate; never fail the arm for it */ }
}

const backend = IS_WINDOWS ? createWindowsCustodyBackend() : null;
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Every runtime directory this file elects into, so teardown can reach every tree. */
const runtimeDirs: string[] = [];

/**
 * Captured at module load — **before** any arm runs, so the end-of-file comparison is against
 * the state this file inherited rather than against itself.
 */
const PRODUCTION_DIGESTS: Record<string, string> = IS_WINDOWS && MODEL_CACHE_AVAILABLE
  ? sourceClosureDigests()
  : {};

/** The two scalar items every client embeds. Both `document`, so both take §4.7's document
 *  budget rather than the 200 ms query budget — a real CPU inference has room. */
const CASES = new Map<string, CorpusCase>(buildCases().map((c) => [c.id, c]));
const ITEM_IDS = ['doc-short', 'doc-tiny'] as const;

/* ========================================================================= */
/* The cross-process comparator                                              */
/* ========================================================================= */

/**
 * Base64 of raw Float32 bytes → a `Uint32` view, compared as integers.
 *
 * **Never Float32 values** (convention 4): `===` on floats silently passes any NaN for any
 * other, so a corrupted vector could compare equal to a different corrupted vector.
 *
 * The bytes are **copied into a fresh `ArrayBuffer`** rather than viewed in place.
 * `Buffer.from(b64, 'base64')` may return a view into Node's shared pool at an arbitrary
 * `byteOffset`, and `new Uint32Array(buffer, byteOffset, …)` throws `RangeError` unless that
 * offset is 4-aligned — an instrument that works until the pool happens to hand back an
 * unaligned slice, then fails in a way that looks like a decode defect.
 */
function u32(b64: string): Uint32Array {
  const bytes = Buffer.from(b64, 'base64');
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Uint32Array(copy.buffer);
}

function bitwiseEqual(a: string, b: string): boolean {
  const x = u32(a);
  const y = u32(b);
  if (x.length === 0 || x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return false;
  return true;
}

/* ========================================================================= */
/* The client-process runner                                                 */
/* ========================================================================= */

interface ClientRun {
  readonly result: ClientResult | null;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly resultPath: string;
}

function jobFor(tag: string, dir: string, over: Partial<ClientJob> = {}): ClientJob {
  const items = ITEM_IDS.map((id) => {
    const c = CASES.get(id);
    if (c === undefined) throw new Error(`corpus case ${id} is missing`);
    return { id: c.id, kind: c.kind, text: c.text };
  });
  return {
    tag,
    runtimeDirectory: dir,
    cacheRoot: cpuModelsRoot(),
    supervisorEntry: SUPERVISOR_ENTRY,
    workerEntry: WORKER_ENTRY,
    buildIdentity: 'sams-test-e2e',
    autoStart: true,
    serviceClass: 'foreground',
    lockWaitMs: 20_000,
    // Generous: a cold supervisor must bind, spawn a worker, and load a 137 MB model before
    // it publishes `ready`. §4.7's wait is what covers that window.
    startWaitMs: 120_000,
    handshakeTimeoutMs: 20_000,
    items,
    resultPath: join(ROOT, `${tag}.result.json`),
    ...over,
  };
}

// CP-stm-097 A: the exact opaque model root reaches both profile reconstruction
// and the worker's offline loader, including real Windows argv quoting.
function cpuModelsRoot(): string {
  return join(getCurrentIsolationLayout().xdgCacheHome, 'e2e models with spaces');
}

function expectCpuRootHasNoFp16(modelsRoot: string): void {
  expect(existsSync(join(modelArtifactBaseIn(modelsRoot), 'onnx', 'model_fp16.onnx')),
    'the fp16 artifact is deliberately NOT staged in the actual CPU worker root').toBe(false);
}

/**
 * CP-stm-097 A: job.cacheRoot is the actual root for both halves. Any XDG
 * override below is isolation only, not a second profile/load-root contract.
 * @param cacheHomeOverride Redirect the CLIENT's `XDG_CACHE_HOME`, for arms whose binding
 *   needs a closure the shared isolated cache deliberately does not stage.
 *
 * **Why an override exists at all.** `job.cacheRoot` reaches the *supervisor and worker* (as
 * `--cache-root`); it does not reach the client, which resolves its own models root from the
 * ambient environment to reconstruct §4.4's expected profile. An arm running a non-CPU/q8
 * binding therefore needs both, pointed at the same root, or the client digests one closure
 * while the worker loads another.
 *
 * **Why it is CHECKED rather than merely documented.** `XDG_CACHE_HOME` is a
 * `PROTECTED_ENV_KEYS` member, and `buildIsolatedProcessEnvironment` rejects it as metadata
 * precisely so a test cannot redirect an isolation-critical path. Spreading a replacement over
 * the returned object would route around that guard by construction — benign for this value,
 * and an open door for the next caller. `assertPathInsideIsolationRoot` keeps the guard's
 * actual purpose: the override is permitted, and it cannot leave the sandbox.
 */
function spawnClient(
  job: ClientJob,
  cacheHomeOverride?: string,
): { proc: ReturnType<typeof Bun.spawn>; jobPath: string } {
  const jobPath = join(ROOT, `${job.tag}.job.json`);
  writeFileSync(jobPath, JSON.stringify(job, null, 2));
  // Convention 1. The supervisor this client elects builds its OWN environment from
  // `launch.ts`'s allowlist; what crosses here is only what the client itself needs.
  const base = buildCurrentIsolatedChildEnvironment() as Record<string, string>;
  const env = cacheHomeOverride === undefined
    ? base
    : { ...base, XDG_CACHE_HOME: assertPathInsideIsolationRoot(cacheHomeOverride) };
  const proc = Bun.spawn([process.execPath, CLIENT_ENTRY, jobPath], {
    cwd: PACKAGE_ROOT,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { proc, jobPath };
}

async function collectClient(
  proc: ReturnType<typeof Bun.spawn>,
  job: ClientJob,
): Promise<ClientRun> {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  const result = existsSync(job.resultPath)
    ? (JSON.parse(readFileSync(job.resultPath, 'utf8')) as ClientResult)
    : null;
  return { result, exitCode, stdout, stderr, resultPath: job.resultPath };
}

async function runClient(job: ClientJob, cacheHomeOverride?: string): Promise<ClientRun> {
  const { proc } = spawnClient(job, cacheHomeOverride);
  return collectClient(proc, job);
}

/** Everything the arm needs to explain a failure, in one string. */
function describeRun(run: ClientRun): string {
  return `exit=${run.exitCode} error=${run.result?.error ?? '(no result file)'} `
    + `availability=${JSON.stringify(run.result?.availability ?? [])} `
    + `stderr(tail)=${run.stderr.slice(-2500)}`;
}

/* ========================================================================= */
/* Process census — identification, and the safety check before any kill     */
/* ========================================================================= */

interface ProcRow {
  readonly ProcessId: number;
  readonly ParentProcessId: number;
  readonly CommandLine: string | null;
}

/**
 * Every `bun.exe` on the host, with its parent and command line.
 *
 * **The whole set is fetched and filtered here rather than filtered in the query**, so the
 * same call serves both the positive control (this test process must appear) and every
 * arm — and so the instrument's silence for one runtime directory is attributable to that
 * directory rather than to a mis-quoted filter.
 *
 * **Most `bun.exe` processes on this host are the user's long-lived OpenCode sessions.**
 * Nothing here is ever killed by name; every kill is gated on a command line naming this
 * arm's own runtime directory, or on a parent that is one of those processes.
 */
function bunProcesses(): ProcRow[] {
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$r = Get-CimInstance Win32_Process -Filter \"Name='bun.exe'\" "
    + '| Select-Object ProcessId,ParentProcessId,CommandLine; '
    + 'ConvertTo-Json -InputObject @($r) -Compress -Depth 3';
  const out = Bun.spawnSync([shell, '-NoProfile', '-NonInteractive', '-Command', script], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const text = new TextDecoder().decode(out.stdout).trim();
  if (text.length === 0) return [];
  try {
    return JSON.parse(text) as ProcRow[];
  } catch {
    return [];
  }
}

/** Supervisors elected into one runtime directory. Exact: argv carries `--runtime-dir R`. */
function supervisorsFor(dir: string): ProcRow[] {
  return bunProcesses().filter((p) =>
    p.CommandLine !== null
    && p.CommandLine.includes('supervisor-main.ts')
    && p.CommandLine.includes(dir));
}

/** The worker a given supervisor spawned: its child, running `worker.ts`. */
function workersOf(supervisorPid: number): ProcRow[] {
  return bunProcesses().filter((p) =>
    p.ParentProcessId === supervisorPid
    && p.CommandLine !== null
    && p.CommandLine.includes('worker.ts'));
}

/** Is `pid` a member of the outer job addressed by `dir`? The §9.1 item 11 idiom. */
async function inOuterTree(dir: string, pid: number): Promise<boolean> {
  if (backend === null) return false;
  const address = await backend.deriveTreeAddress(dir);
  if (!address.ok) return false;
  const identity = await backend.readProcessIdentity(pid);
  if (!identity.ok) return false;
  const contains = await backend.containsProcess(address.value, identity.value);
  return contains.ok && contains.value;
}

/* ========================================================================= */
/* Teardown — nothing this file starts may outlive it                        */
/* ========================================================================= */

/**
 * Terminate one arm's tree.
 *
 * **This is not optional hygiene.** A supervisor survives the client that elected it by
 * design (§4.11.4: the outer job handle is duplicated into it and the client's copy closed),
 * and no argv flag carries the idle window, so a spawned supervisor left alone holds a
 * resident 137 MB model for `SUPERVISOR_IDLE_SHUTDOWN_MS` — **300,000 ms**.
 *
 * Termination is by **job name** through the production `MonitorTreeOps`, which cannot reach
 * outside the tree this arm's own runtime directory addresses. The PID sweep afterwards is a
 * fallback for the case where the job object never formed, and it is gated on a command line
 * naming this arm's directory.
 */
async function terminateTreeFor(dir: string): Promise<void> {
  if (backend === null) return;
  try {
    await createCustodyTreeOps(backend).terminateTree(dir);
  } catch { /* the tree may already be gone */ }

  for (const sup of supervisorsFor(dir)) {
    for (const w of workersOf(sup.ProcessId)) {
      try { process.kill(w.ProcessId); } catch { /* already gone */ }
    }
    try { process.kill(sup.ProcessId); } catch { /* already gone */ }
  }
}

beforeAll(() => {
  if (!IS_WINDOWS) return;
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'OWNER.txt'), 'CP-063 Stage A pass 14 — Partner-Opus. Disposable.\n');
  if (MODEL_CACHE_AVAILABLE) stageModelCacheInto(cpuModelsRoot());
});

afterAll(async () => {
  if (!IS_WINDOWS) return;
  for (const dir of runtimeDirs) await terminateTreeFor(dir);
  await sleep(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

function freshRuntimeDir(name: string): string {
  // SAMS-01: `R` is made the way SAMS makes it, since the broker refuses an `R` it did not.
  const dir = makeRuntimeFolder(join(ROOT, name));
  // Only `R` — **not** `R/run`. Creating the safe working directory here would mask
  // `ensureSafeWorkingDirectory`, the producer §24.6 found missing behind its own checker.
  mkdirSync(dir, { recursive: true });
  runtimeDirs.push(dir);
  return dir;
}

/* ========================================================================= */
/* A. Attribution and instrument calibration — before any vector is believed */
/* ========================================================================= */

describe('CP-063 pass 14 — attribution and calibration', () => {
  test('ANNOUNCES why these arms did not run — never a silent skip', () => {
    if (!RUNNABLE) {
      // eslint-disable-next-line no-console
      console.warn(`[cp063] end-to-end NOT RUN — windows=${IS_WINDOWS} `
        + `modelCache=${MODEL_CACHE_AVAILABLE} refs=${REFS_PRESENT}`);
    }
    expect(RUNNABLE).toBe(IS_WINDOWS && MODEL_CACHE_AVAILABLE && REFS_PRESENT);
  });

  /**
   * **The comparator is calibrated before it is trusted, in both directions.**
   *
   * A comparator that returned `true` unconditionally would pass every parity assertion in
   * this file, and a green run would establish nothing. So it is first shown to report
   * equality on a known-equal pair and inequality on a **confusable** one: the same corpus
   * case from a *different profile's* oracle — same shape, same dimension, same encoding,
   * different vectors. An obviously-different input (a truncated string, a zero vector)
   * would test nothing, because resemblance is what tests discrimination.
   */
  test.skipIf(!RUNNABLE)('the comparator discriminates — equal, and confusably unequal', () => {
    const a = readRef(REF_A);
    const fp16 = readRef(REF_FP16);
    const mine = a.scalar['doc-short']?.vec;
    const theirs = fp16.scalar['doc-short']?.vec;

    expect(typeof mine, 'the CPU/q8 oracle must carry doc-short').toBe('string');
    expect(typeof theirs, 'the fp16 oracle must carry doc-short').toBe('string');

    expect(bitwiseEqual(mine!, mine!), 'POSITIVE: a vector equals itself').toBe(true);
    expect(bitwiseEqual(mine!, theirs!), 'CONFUSABLE NEGATIVE: fp16 must differ').toBe(false);
    // A single flipped bit must be caught — the property every arm below leans on.
    const bytes = Buffer.from(mine!, 'base64');
    bytes[0] = bytes[0]! ^ 0x01;
    expect(bitwiseEqual(mine!, bytes.toString('base64')), 'one flipped bit must differ').toBe(false);
    expect(u32(mine!).length, 'a 768-dim Float32 vector is 768 u32 words').toBe(768);
  });

  /**
   * The process census is calibrated too, because arm 1's **negative** control rests on it:
   * *"no supervisor process exists"* is only evidence if this instrument can find one.
   */
  test.skipIf(!RUNNABLE)('the process census finds a known process and reports a true absence', () => {
    const rows = bunProcesses();
    expect(rows.length, 'the census must return rows').toBeGreaterThan(0);
    expect(rows.some((p) => p.ProcessId === process.pid),
      'POSITIVE: this very test process is a bun.exe and must appear').toBe(true);
    expect(supervisorsFor(join(ROOT, 'no-such-runtime-directory')).length,
      'NEGATIVE: a directory nothing elected into has no supervisor').toBe(0);
  });
});

/* ========================================================================= */
/* B. Arm 1 — spawn on first request                                         */
/* ========================================================================= */

describe('CP-063 §4.3 — a first request spawns a supervisor and returns a real vector', () => {
  /**
   * **This is §13.3 row 9's keystone clause, and the whole chain is real.**
   *
   * A cold runtime directory, one client process, and no supervisor anywhere. The client
   * discovers `no_supervisor`, takes composition element (e), elects, launches
   * `supervisor-main.ts` into a custodied outer job, and that supervisor spawns the **real**
   * `worker.ts` against the **real** model. The vector that comes back is compared
   * **bitwise** against the A1 oracle.
   *
   * Bitwise-against-the-oracle is what makes this more than a liveness test: it establishes
   * that the vector produced through the entire spawned composition is the *same* vector the
   * incumbent in-process provider produces — which is F1's condition, now measured across
   * four processes instead of one.
   */
  test.skipIf(!RUNNABLE)('cold start → spawned supervisor → real worker → bitwise-correct vector', async () => {
    const dir = freshRuntimeDir('arm1-spawn');
    const job = jobFor('arm1-spawn', dir);
    expect(job.cacheRoot, 'the real custody-spawn root must exercise Windows quoting').toContain(' ');

    // Nothing is serving, and that is asserted rather than assumed: a stale supervisor from a
    // previous arm would make "a supervisor exists afterwards" satisfiable without a spawn.
    expect(supervisorsFor(dir).length, 'no supervisor may exist before the first request').toBe(0);
    expect(readEndpoint(dir).status, 'a cold R has no endpoint record').toBe('absent');

    const run = await runClient(job);

    expect(run.result, `the client must produce a result file — ${describeRun(run)}`).not.toBeNull();
    expect(run.result!.error, `the client must not throw — ${describeRun(run)}`).toBeNull();

    /* ---- the vector, bitwise ---------------------------------------------------- */
    const refA = readRef(REF_A);
    const fp16 = readRef(REF_FP16);
    for (const id of ITEM_IDS) {
      const got = run.result!.items.find((i) => i.id === id);
      expect(got, `item ${id} must be present — ${describeRun(run)}`).toBeDefined();
      expect(got!.vectorB64, `item ${id} must be a vector, not null — ${describeRun(run)}`).not.toBeNull();
      expect(got!.dimensions, `item ${id} dimensions`).toBe(768);
      expect(got!.producingBinding, `item ${id} has same-call façade attribution`).toBe('cpu/q8');

      const oracle = refA.scalar[id]?.vec;
      expect(typeof oracle, `the oracle must carry ${id}`).toBe('string');
      expect(bitwiseEqual(got!.vectorB64!, oracle!),
        `item ${id} must equal the CPU/q8 oracle BITWISE`).toBe(true);

      // The same confusable negative the comparator was calibrated on, now applied to the
      // measured vector: a broker silently running a different profile would be caught here
      // even though the oracle comparison above is the load-bearing one.
      const other = fp16.scalar[id]?.vec;
      if (typeof other === 'string') {
        expect(bitwiseEqual(got!.vectorB64!, other),
          `item ${id} must NOT equal the fp16 oracle`).toBe(false);
      }
    }

    /* ---- the supervisor is a real, distinct, custodied process ------------------- */
    const supervisors = supervisorsFor(dir);
    expect(supervisors.length, `exactly one supervisor must exist — found ${JSON.stringify(supervisors)}`).toBe(1);
    const sup = supervisors[0]!;
    expect(sup.ProcessId, 'the supervisor is not this test process').not.toBe(process.pid);
    expect(sup.ProcessId, 'the supervisor is not the client process').not.toBe(run.result!.pid);
    expect(sup.CommandLine, 'the supervisor runs the real entrypoint').toContain('supervisor-main.ts');
    // §24: the argv contract carries the endpoint but NEVER `T`.
    expect(sup.CommandLine, 'argv carries the runtime directory').toContain('--runtime-dir');
    expect(sup.CommandLine, 'argv carries the isolated cache root').toContain('--cache-root');
    expect(sup.CommandLine, 'the supervisor received the spaced model root').toContain(job.cacheRoot);

    expect(await inOuterTree(dir, sup.ProcessId),
      'the supervisor must live inside the outer named job (§4.11.1a)').toBe(true);

    /* ---- and its worker is the real one, custodied under it --------------------- */
    const workers = workersOf(sup.ProcessId);
    expect(workers.length, `the supervisor must own exactly one worker — ${JSON.stringify(workers)}`).toBe(1);
    expect(workers[0]!.CommandLine, 'the worker is the real entrypoint').toContain('worker.ts');
    expect(workers[0]!.CommandLine, 'private argv carries the required model-root flag').toContain(WORKER_MODELS_ROOT_FLAG);
    expect(workers[0]!.CommandLine, 'the Windows-spawned worker received the complete spaced root').toContain(job.cacheRoot);
    expect(await inOuterTree(dir, workers[0]!.ProcessId),
      'the worker must also be inside the outer tree').toBe(true);

    /* ---- the records the next election will read -------------------------------- */
    const generations = readGenerations(dir);
    expect(generations.status, 'the elector wrote a generations record').toBe('ok');
    if (generations.status === 'ok') {
      expect(generations.record.generationsOpened, 'exactly one generation was opened').toBe(1);
    }
    expect(readEndpoint(dir).status, 'the endpoint record was published').toBe('ok');
    expect(readToken(dir).status, 'the token record was published').toBe('ok');

    await terminateTreeFor(dir);
  }, 300_000);

  /**
   * **The same chain, on the GPU — the arm B1 could not run, and the reason it could not.**
   *
   * B1 measured WebGPU/fp16 parity as bitwise-exact, but every one of those results was
   * reached by an **in-process** composition that constructed the provider directly. The
   * production auto-start path was not merely untested on the GPU: it was *incapable* of it.
   * `SpawnSupervisorFn` carried `{endpoint, runtimeDirectory}`, `supervisor-main.ts` calls
   * `runSupervisor(parsed.value, platform)` with no options, and `runSupervisor` resolved
   * `options.executionProvider ?? 'cpu'` — so an elector that issued for `webgpu` produced a
   * **CPU** supervisor, silently, every time.
   *
   * This arm is the one that could not have passed before the sixth flag, and it is what makes
   * "a client can auto-start a GPU worker" a measurement rather than a claim. Three things are
   * established together, and each would fail on its own:
   *
   *   1. The real spawned supervisor's **command line carries `--execution-provider webgpu`**
   *      — read off the live process, not off the code that built it.
   *   2. The vector returned through the whole four-process chain is **bitwise identical to
   *      the fp16 oracle**, so the GPU worker really loaded the fp16 binding.
   *   3. It is **NOT** the CPU/q8 oracle — the confusable negative, same corpus, same shape,
   *      same dimension, same encoding. Without it, a silent CPU fallback would satisfy (2)
   *      against the wrong reference and read as success.
   *
   * ## What it took to make this arm run — recorded so it is not re-derived
   *
   * Three obstacles, none of them in `src/`, each diagnosed rather than guessed:
   *
   *   1. **The opt-in marker did not cross the isolation boundary.** `test.skipIf` is
   *      evaluated in the isolated *child*, whose environment comes from
   *      `buildIsolatedProcessEnvironment` — not from `process.env`. `CP063_GPU=1` set in the
   *      operator's shell left the arm skipping while the runner still exited 0: a silent
   *      non-run that reads exactly like a pass. Fixed by adding the key to
   *      `SAFE_INHERITED_ENV_KEYS`, beside the existing `SAMS_TEST_SIGNAL_FIXTURE` precedent.
   *
   *   2. **The client digests a different root than the worker loads from.**
   *      `client-process.ts` reconstructs §4.4's expected profile from its **ambient** models
   *      root (`XDG_CACHE_HOME`), while `job.cacheRoot` reaches only the supervisor and worker
   *      (as `--cache-root`). Staging fp16 into a private `gpuCacheRoot` was therefore
   *      necessary and not sufficient — the client still digested the shared isolated cache
   *      and died `ENOENT` on `model_fp16.onnx` before any worker existed. Fixed by pointing
   *      BOTH halves at `gpuCacheRoot` through `spawnClient`'s checked override.
   *
   *      Staging fp16 into the *shared* cache would also have made this arm run, and was
   *      rejected: `worker-fixture.ts` stages exactly the CPU/q8 closure *"so a silent fp16
   *      fallback fails loudly"*, and arm E asserts that absence. That safeguard protects
   *      every CPU arm in this file and outranks this one.
   *
   *   3. **`nvidia-smi` cannot answer inside the isolated child** — exit 255, empty stderr,
   *      under a bare name and the absolute `System32` path alike, while answering normally
   *      from an ordinary shell. See {@link readFreeVram} for why the gate records that as a
   *      reason and proceeds on the operator's marker rather than failing closed on an
   *      instrument that cannot run here.
   */
  test.skipIf(!RUNNABLE || !GPU_REQUESTED)(
    'REAL CHAIN on the GPU: cold start -> spawned supervisor -> webgpu/fp16 worker -> bitwise-correct vector',
    async () => {
      /* ---- the gate, BEFORE the spawn --------------------------------------------- */
      //
      // §13.5.1 clause 3 is a universal over GPU arms, and this arm was its one exception
      // (Fresh B-2). The reading is taken HERE — by the test process, immediately before the
      // spawn that loads a model — and it is RECORDED, because a measurement that leaves no
      // trace cannot afterwards be shown to have preceded anything.
      const vram = readFreeVram();
      gateLog(`realchain-gpu: reading ${'mib' in vram ? `free=${String(vram.mib)}MiB` : `UNMEASURABLE ${vram.unmeasurable}`}`);
      expect('mib' in vram,
        `the gate must be MEASURED immediately before the spawn - ${'mib' in vram ? '' : vram.unmeasurable}`)
        .toBe(true);
      if (!('mib' in vram)) throw new Error('unreachable');
      expect(vram.mib,
        `a model-loading GPU spawn is refused below ${VRAM_GATE_MIB} MiB free - saw ${String(vram.mib)}`)
        .toBeGreaterThanOrEqual(VRAM_GATE_MIB);
      gateLog(`realchain-gpu: OPEN free=${String(vram.mib)}MiB >= ${VRAM_GATE_MIB}MiB - spawning`);

      /* ---- the fp16 closure, staged into a cache root of ITS OWN -------------------- */
      //
      // **The shared isolated cache is left fp16-free on purpose, and that is not incidental.**
      // `worker-fixture.ts` stages exactly the CPU/q8 closure, and arm E asserts the fp16
      // artifact is absent from it — because that absence is what makes a silent fp16 fallback
      // fail loudly instead of quietly returning different vectors. Staging fp16 into the
      // shared root to make this arm run would delete that property for every CPU arm in the
      // file, trading a real safeguard for a convenience.
      //
      // So this arm gets its own root, staged through B1's per-binding
      // `stageModelClosureInto`. Copy-never-link means the staged bytes are identical to the
      // production cache's, so the client's digest reconstruction and the worker's load agree
      // even though they resolve different roots.
      const gpuCacheRoot = join(ROOT, 'gpu cache with spaces');
      stageModelClosureInto(gpuCacheRoot, { executionProvider: 'webgpu', dtype: 'fp16' });

      const dir = freshRuntimeDir('arm1-gpu');
      const job = jobFor('arm1-gpu', dir, {
        binding: { executionProvider: 'webgpu', dtype: 'fp16' },
        cacheRoot: gpuCacheRoot,
      });

      expect(supervisorsFor(dir).length, 'no supervisor may exist before the first request').toBe(0);
      expect(readEndpoint(dir).status, 'a cold R has no endpoint record').toBe('absent');

      // Both halves point at the SAME root: the client digests its expected closure from
      // `XDG_CACHE_HOME`, the worker loads from `--cache-root`. Pointed apart, §4.4 refuses.
      const run = await runClient(job, gpuCacheRoot);
      expect(run.result, `the client must produce a result file - ${describeRun(run)}`).not.toBeNull();
      expect(run.result!.error, `the client must not throw - ${describeRun(run)}`).toBeNull();

      /* ---- (1) the SIXTH FLAG, read off the live process --------------------------- */
      const supervisors = supervisorsFor(dir);
      expect(supervisors.length,
        `exactly one supervisor must exist - found ${JSON.stringify(supervisors)}`).toBe(1);
      const sup = supervisors[0]!;
      expect(sup.CommandLine, 'the supervisor runs the real entrypoint').toContain('supervisor-main.ts');
      expect(sup.CommandLine, 'argv carries the sixth flag').toContain('--execution-provider');
      expect(sup.CommandLine,
        "and it carries the ELECTOR'S provider - a CPU default is the defect this arm exists for")
        .toContain('webgpu');
      // §24 unchanged by the widening: the token is still never on argv.
      expect(sup.CommandLine, '`T` is still absent from argv').not.toContain('--token');

      /* ---- (2) and (3) the vector, bitwise, with its confusable negative ----------- */
      const fp16 = readRef(REF_FP16);
      const q8 = readRef(REF_A);
      for (const id of ITEM_IDS) {
        const got = run.result!.items.find((i) => i.id === id);
        expect(got, `item ${id} must be present - ${describeRun(run)}`).toBeDefined();
        expect(got!.vectorB64, `item ${id} must be a vector, not null - ${describeRun(run)}`).not.toBeNull();
        expect(got!.dimensions, `item ${id} dimensions`).toBe(768);
        expect(got!.producingBinding, `item ${id} has same-call façade attribution`).toBe('webgpu/fp16');

        const oracle = fp16.scalar[id]?.vec;
        expect(typeof oracle, `the fp16 oracle must carry ${id}`).toBe('string');
        expect(bitwiseEqual(got!.vectorB64!, oracle!),
          `item ${id} must equal the WebGPU/fp16 oracle BITWISE`).toBe(true);

        const other = q8.scalar[id]?.vec;
        expect(typeof other, `the q8 oracle must carry ${id} for the negative to mean anything`).toBe('string');
        expect(bitwiseEqual(got!.vectorB64!, other!),
          `item ${id} must NOT equal the CPU/q8 oracle - a silent CPU fallback fails HERE`).toBe(false);
      }

      /* ---- the worker is real, custodied, and the one that served ------------------ */
      const workers = workersOf(sup.ProcessId);
      expect(workers.length, `the supervisor must own exactly one worker - ${JSON.stringify(workers)}`).toBe(1);
      expect(workers[0]!.CommandLine, 'the worker is the real entrypoint').toContain('worker.ts');
      expect(workers[0]!.CommandLine, 'private argv carries the required model-root flag').toContain(WORKER_MODELS_ROOT_FLAG);
      expect(workers[0]!.CommandLine, 'the Windows-spawned worker received the complete spaced root').toContain(gpuCacheRoot);
      expect(await inOuterTree(dir, workers[0]!.ProcessId), 'the worker is inside the outer tree').toBe(true);

      // §4.4 refuses any peer whose profile is not exact-equal to the client's reconstruction,
      // so a returned vector is itself proof the worker ran THIS binding. Pinned explicitly so
      // the arm states which binding it was served on rather than leaving it inferred.
      expect(run.result!.canonicalProfile, 'the client was served on the GPU binding').toContain('webgpu');

      await terminateTreeFor(dir);
    },
    600_000,
  );

  /**
   * **The confusable negative for the entire chain.**
   *
   * The *same* client, the *same* cold directory, the *same* request — with `deps.autoStart`
   * absent, which §25.1 makes the switch that decides whether a client ever elects. It must
   * return null and spawn nothing.
   *
   * Without this, a green arm above is satisfiable by a client that would have got a vector
   * some other way — from a supervisor a previous arm left running, or from a chain that
   * never needed element (e) at all. This is what makes the spawn *attributable to the
   * auto-start path* rather than merely coincident with it.
   */
  test.skipIf(!RUNNABLE)('CONTROL — the same client without autoStart returns null and spawns nothing', async () => {
    const dir = freshRuntimeDir('arm1-control');
    const run = await runClient(jobFor('arm1-control', dir, { autoStart: false }));

    expect(run.result, `the control client must produce a result — ${describeRun(run)}`).not.toBeNull();
    expect(run.result!.error, 'the control client must not throw').toBeNull();
    for (const item of run.result!.items) {
      expect(item.vectorB64, `${item.id} must be null without autoStart`).toBeNull();
      expect(item.producingBinding, 'no nonexistent vector is attributed').toBeNull();
    }
    // §4.3: discovery found nothing serving and the client did not elect.
    expect(run.result!.availability.map((a) => a.reason),
      'exactly one unavailability per item, and it is `unreachable`')
      .toEqual(ITEM_IDS.map(() => 'unreachable'));

    expect(supervisorsFor(dir).length, 'a client that cannot elect starts nothing').toBe(0);
    expect(readEndpoint(dir).status, 'and publishes no endpoint').toBe('absent');
  }, 120_000);
});

/* ========================================================================= */
/* C. Arm 2 — the concurrent-start race                                      */
/* ========================================================================= */

describe('CP-063 §4.3 — the concurrent-start race', () => {
  /**
   * **The race, with the interpreter's startup cost removed from it.**
   *
   * Two `Bun.spawn` calls are skewed by hundreds of milliseconds, so the second client would
   * ordinarily *discover* the first's supervisor rather than contend for the election lock.
   * Both are correct §4.3 outcomes — but only one of them is a race, and an arm that silently
   * measured the wrong one would be green while establishing nothing about contention. Each
   * client therefore arms itself (imports done, profile digested) and holds at a file gate the
   * parent releases once both are ready.
   *
   * **What is asserted is the invariant, not the winner.** Whether the loser took `lost_race`
   * and waited, or discovered a bound endpoint and connected, is reported rather than
   * asserted: §4.3 permits both and pinning one would make this arm fail on a correct system.
   * `generationsOpened === 1` is the discriminator that matters — §4.11.5 increments it once
   * per issuance, under the lock, so two issuances cannot hide behind one surviving process.
   */
  test.skipIf(!RUNNABLE)('EXACTLY ONE supervisor serves both concurrent clients, each bitwise-correct', async () => {
    const dir = freshRuntimeDir('arm2-race');
    const gate = join(ROOT, 'arm2-race.gate');

    const jobA = jobFor('arm2-race-a', dir, { startGate: gate });
    const jobB = jobFor('arm2-race-b', dir, { startGate: gate });

    expect(supervisorsFor(dir).length, 'nothing may be serving before the race').toBe(0);

    const a = spawnClient(jobA);
    const b = spawnClient(jobB);

    // Wait until BOTH have armed, then release them together. A timeout here means a client
    // died before arming, which `collectClient` below will explain.
    const armedA = `${jobA.resultPath}.armed`;
    const armedB = `${jobB.resultPath}.armed`;
    const armDeadline = Date.now() + 120_000;
    while ((!existsSync(armedA) || !existsSync(armedB)) && Date.now() < armDeadline) {
      await sleep(20);
    }
    const bothArmed = existsSync(armedA) && existsSync(armedB);
    writeFileSync(gate, 'go');

    const runA = await collectClient(a.proc, jobA);
    const runB = await collectClient(b.proc, jobB);

    expect(bothArmed,
      `both clients must reach the gate — A=${describeRun(runA)} B=${describeRun(runB)}`).toBe(true);

    for (const [label, run] of [['A', runA], ['B', runB]] as const) {
      expect(run.result, `client ${label} must produce a result — ${describeRun(run)}`).not.toBeNull();
      expect(run.result!.error, `client ${label} must not throw — ${describeRun(run)}`).toBeNull();
    }

    /* ---- what the race produced, gathered before anything is asserted ------------- */
    const generations = readGenerations(dir);
    const opened = generations.status === 'ok' ? generations.record.generationsOpened : -1;
    const supervisors = supervisorsFor(dir);
    const membership: Array<{ pid: number; inTree: boolean; workers: number }> = [];
    for (const s of supervisors) {
      membership.push({
        pid: s.ProcessId,
        inTree: await inOuterTree(dir, s.ProcessId),
        workers: workersOf(s.ProcessId).length,
      });
    }

    // eslint-disable-next-line no-console
    console.warn(`[cp063] race outcome — opened=${opened} supervisors=${supervisors.length} `
      + `membership=${JSON.stringify(membership)} `
      + `A pid=${runA.result!.pid} avail=${JSON.stringify(runA.result!.availability)} `
      + `embedMs=${runA.result!.embedMs}; `
      + `B pid=${runB.result!.pid} avail=${JSON.stringify(runB.result!.availability)} `
      + `embedMs=${runB.result!.embedMs}`);

    /* ---- THE SINGLETON — asserted, not reported ----------------------------------- */
    //
    // **This is the assertion pass 14 could not make**, and the change that earned it is
    // §4.11.5's under-lock liveness re-probe (Rev 39). Before it, two clients released
    // together both observed `no_supervisor`, both elected — serially under the lock — and
    // **two live supervisors resulted**, each with its own worker and its own resident model,
    // both clients served bitwise-correctly, the fork invisible at the call site.
    //
    // The invariant is now structural rather than tuning-dependent. The loser of the race
    // acquires the lease, re-probes the pair the winner published, finds a live or starting
    // supervisor, and returns `lost_race` **without touching a record** — then attaches
    // through §4.7's bounded wait, exactly as a client that had *found* a supervisor does.
    //
    // `generationsOpened === 1` is the sharper of the two: §4.11.5 increments it once per
    // issuance under the lock, so a second issuance cannot hide behind a supervisor that
    // happened to exit. `supervisors.length === 1` is what a user would notice — one resident
    // model instead of two.
    expect(generations.status, 'a generations record exists').toBe('ok');
    expect(opened, 'EXACTLY ONE generation was issued — the loser did not re-issue').toBe(1);
    expect(supervisors.length,
      `EXACTLY ONE supervisor is serving both clients — found ${JSON.stringify(membership)}`).toBe(1);
    for (const m of membership) {
      // Custody holds even when the singleton does not: a second supervisor is assigned into
      // the SAME outer job, because `createNamedJob` on an existing name opens the existing
      // object. Containment survives the fork; it does not prevent it.
      expect(m.inTree, `supervisor ${m.pid} must be custodied`).toBe(true);
      expect(m.workers, `supervisor ${m.pid} must own exactly one worker`).toBe(1);
    }

    /* ---- and BOTH clients were served, bitwise ------------------------------------ */
    const refA = readRef(REF_A);
    for (const [label, run] of [['A', runA], ['B', runB]] as const) {
      for (const id of ITEM_IDS) {
        const got = run.result!.items.find((i) => i.id === id);
        expect(got?.vectorB64, `client ${label} item ${id} must be a vector — ${describeRun(run)}`)
          .not.toBeNull();
        expect(bitwiseEqual(got!.vectorB64!, refA.scalar[id]!.vec!),
          `client ${label} item ${id} must equal the oracle BITWISE`).toBe(true);
      }
    }

    await terminateTreeFor(dir);
  }, 300_000);

  /**
   * **The singleton, pinned without processes and without timing — the repair of pass 14.**
   *
   * The process arm above cannot make the race deterministic: whether B's discovery lands
   * before A's `writeEndpoint` is a genuine race. This one asserts the property directly on
   * `elect`, where it is a straight-line fact, and it is what makes the arm above assertable
   * at all rather than merely reported.
   *
   * **What pass 14 measured here, and what changed.** §4.11.5's issuance order had *two gates
   * and neither was a liveness check* — `electionBlock` (the failure bound) and §4.11.6's GPU
   * posture. Nothing between acquiring the lock and issuing asked whether a supervisor was
   * *already serving*, so a client that **waited** for the lock rather than losing the race
   * became the next elector and rotated a live generation's pair out from under it. The
   * singleton held only while `lockWaitMs` was shorter than the winner's lock hold —
   * tuning-dependent, and the wrong way round, since a *shorter* wait made the system more
   * correct. Two live supervisors resulted, each with its own resident model, both clients
   * served bitwise-correctly, the fork invisible at the call site.
   *
   * Rev 39's decision closes it with §4.11.3's own idiom — *"one final under-lock record
   * re-probe"* — applied to issuance: acquiring the lease no longer implies the right to
   * issue. **This arm drives the REAL `createElectionLiveness`**, not a canned verdict, so it
   * exercises the composition the production client wires; only the two platform instruments
   * are injected, exactly as `elect`'s lock and spawn always have been.
   */
  test.skipIf(!IS_WINDOWS)('§4.11.5 issuance RE-PROBES under the lease — a live pair is left alone', async () => {
    const dir = join(ROOT, 'elect-reprobe');
    mkdirSync(dir, { recursive: true });

    const spawned: string[] = [];
    const lock: ElectionLock = {
      async tryAcquire() { return { release: async (): Promise<void> => { /* uncontended */ } }; },
    };
    let probes = 0;
    const deps = {
      lock,
      // The real composer. `treeLiveness` is `dead` throughout — deliberately, so the verdict
      // can only come from the PROBE finding a proven peer. A composer that answered `alive`
      // from the tree would pass this arm without ever probing.
      liveness: createElectionLiveness({
        treeLiveness: async (): Promise<'alive' | 'dead' | 'unavailable'> => 'dead',
        probe: async () => {
          probes += 1;
          return {
            status: 'healthy' as const,
            health: {
              protocolVersion: PROTOCOL_VERSION,
              buildIdentity: 'sams-test-e2e',
              singletonScope: null,
              workerGeneration: 'a'.repeat(32),
              state: 'ready' as const,
              executionProfile: null,
              runtimeFacts: {},
            },
          };
        },
      }),
      spawn: async ({ endpoint }: { endpoint: string; runtimeDirectory: string }): Promise<void> => {
        spawned.push(endpoint);
      },
      failureBound: { threshold: 8, windowMs: 600_000, cooldownMs: 0 },
      nowMs: (): number => Date.now(),
    };
    const request = { runtimeDirectory: dir, executionProvider: 'cpu' as const, lockWaitMs: 0 };

    const first = await elect(request, deps);
    expect(first.status, 'the first election issues').toBe('elected');
    expect(probes, 'a COLD `R` is answered from the paired read — no probe, no FFI').toBe(0);
    const afterFirst = readEndpoint(dir);
    expect(afterFirst.status).toBe('ok');
    if (afterFirst.status !== 'ok') throw new Error('unreachable');
    const g1 = readGenerations(dir);
    expect(g1.status).toBe('ok');
    if (g1.status !== 'ok') throw new Error('unreachable');
    expect(g1.record.generationsOpened, 'one generation is open').toBe(1);
    expect(g1.record.generationsClosed, 'and it has not closed').toBe(0);

    // `R` now holds exactly what a LIVE supervisor leaves behind: a well-formed published
    // pair belonging to an open generation. The losing client of the race arrives here.
    const second = await elect(request, deps);

    expect(second.status,
      'the live pair is re-probed under the lease, and issuance is refused').toBe('lost_race');
    if (second.status === 'lost_race') {
      // The discriminator: `lost_race` is also what a client that never got the lock returns,
      // and this client demonstrably HELD it (the lock above always grants).
      expect(second.reason).toBe('supervisor_live');
    }
    expect(probes, 'the re-probe consulted the endpoint exactly once').toBe(1);

    const g2 = readGenerations(dir);
    expect(g2.status).toBe('ok');
    if (g2.status !== 'ok') throw new Error('unreachable');
    expect(g2.record.generationsOpened, 'NO second generation is opened').toBe(1);

    const afterSecond = readEndpoint(dir);
    expect(afterSecond.status).toBe('ok');
    if (afterSecond.status !== 'ok') throw new Error('unreachable');
    expect(afterSecond.record.endpoint,
      "the live generation's endpoint is left in place — its supervisor is not orphaned")
      .toBe(afterFirst.record.endpoint);
    expect(spawned.length, 'and no second supervisor is spawned').toBe(1);
  });
});

/* ========================================================================= */
/* D. Arm 3 — idle exit through a SPAWNED supervisor: the argv gap, measured  */
/* ========================================================================= */

describe('CP-063 §4.9 — the idle window travels on argv as the seventh flag', () => {
  /**
   * **This arm formerly asserted the OPPOSITE, and the reversal is recorded rather than
   * quietly overwritten** — because the clause it argued from is still correct, and following
   * it is what now produces the other answer.
   *
   * Until Rev 48 this file asserted *"the argv contract carries no idle window, and refuses
   * one"*, on the ground that the closed flag set exists so a future `election.ts` cannot
   * *"start a supervisor configured differently than its elector believed"*, and that *"the
   * test of a new flag is whether it carries something the elector must be able to make the
   * spawned process act on — a provider is; an idle window is not."*
   *
   * That last judgement was true **while the window was a fixed constant on both sides**. An
   * elector and its supervisor both resolved `SUPERVISOR_IDLE_SHUTDOWN_MS`, so there was no
   * belief for a flag to carry and nothing the two could disagree about.
   *
   * **Rev 48 changes the antecedent, not the rule.** `embedding_broker_idle_shutdown_ms` makes
   * the window configuration, and configuration is exactly what an elector holds a belief
   * about. A host configured for 60,000 ms that spawned a supervisor resolving the 300,000 ms
   * constant would be a supervisor configured differently than its elector believed — B1's
   * harm, reached by B1's route. Withholding the flag would now *cause* the failure the closed
   * set exists to prevent, so the seventh flag is what keeps the old rule true.
   *
   * The old arm's second objection — that a flag puts a timing knob on a command line
   * readable by any same-user process — is answered the way the sixth flag answered it: a
   * duration is not a secret, it is already recoverable from the process's own command line
   * and published in health, and `T` remains behind `R/token`'s DACL. That is asserted below
   * rather than argued.
   */
  test.skipIf(!IS_WINDOWS)('the contract renders SEVEN flags, round-trips, and still excludes `T`', () => {
    // A deliberately NON-DEFAULT window, so every assertion below discriminates "carried" from
    // "resolved at the far end". With 300,000 here, a supervisor that ignored the flag and fell
    // back to the constant would satisfy the round-trip and read as success.
    const configured = 47_000;
    const argv = buildSupervisorArgv({
      runtimeDirectory: 'R', endpoint: 'E', workerEntry: 'W', cacheRoot: 'C', buildIdentity: 'B',
      executionProvider: 'cpu', idleShutdownMs: configured,
    });
    expect(argv, 'the contract is exactly seven flags, and `T` is not among them').toEqual([
      '--runtime-dir', 'R', '--endpoint', 'E', '--worker-entry', 'W',
      '--cache-root', 'C', '--build-identity', 'B', '--execution-provider', 'cpu',
      '--idle-shutdown-ms', '47000',
    ]);
    // §24 is unchanged by the widening: the token never crosses onto a command line.
    expect(argv).not.toContain('--token');
    expect(argv.join(' ')).not.toContain('token');

    // POSITIVE CONTROL: the parser accepts the contract its own renderer produces …
    const parsed = parseSupervisorArguments(argv);
    expect(parsed.ok, 'the renderer and the parser agree').toBe(true);
    // … and returns the CONFIGURED value as a number, not the default. This is the assertion
    // the whole flag exists for.
    if (parsed.ok) {
      expect(parsed.value.idleShutdownMs).toBe(configured);
      expect(parsed.value.idleShutdownMs).not.toBe(SUPERVISOR_IDLE_SHUTDOWN_MS);
    }

    // … and still REFUSES an EIGHTH flag, rather than ignoring it. The set remains closed; it
    // is closed one member wider than before.
    const widened = parseSupervisorArguments([...argv, '--verbose', '1']);
    expect(widened.ok, 'an unknown flag is refused, not dropped').toBe(false);
    if (!widened.ok) expect(widened.reason).toContain('unknown argument');

    // The default is still pinned, because it is what an unconfigured host runs and why
    // `terminateTreeFor` is mandatory rather than tidy in the arms above.
    expect(SUPERVISOR_IDLE_SHUTDOWN_MS).toBe(300_000);
  });

  /**
   * **The values the parser must refuse, each a near-miss of an accepted one.**
   *
   * A parser that merely rejected obvious junk would pass a `'abc'` check and still admit
   * every case here — which is what makes these confusable rather than decorative. The
   * consequence of admitting one is not a loud failure: `Number('abc')` is `NaN`, and
   * `NaN >= windowMs` is false forever, so the supervisor would simply never retire.
   */
  test.skipIf(!IS_WINDOWS)('the seventh flag refuses non-integers and out-of-range windows', () => {
    const withWindow = (value: string): ReturnType<typeof parseSupervisorArguments> =>
      parseSupervisorArguments([
        '--runtime-dir', 'R', '--endpoint', 'E', '--worker-entry', 'W',
        '--cache-root', 'C', '--build-identity', 'B', '--execution-provider', 'cpu',
        '--idle-shutdown-ms', value,
      ]);

    // POSITIVE CONTROLS at both boundaries — inclusive, so a parser that refused everything
    // fails here rather than passing the negatives by accident.
    expect(withWindow(String(SUPERVISOR_IDLE_SHUTDOWN_MIN_MS)).ok, 'the floor is accepted').toBe(true);
    expect(withWindow(String(SUPERVISOR_IDLE_SHUTDOWN_MAX_MS)).ok, 'the ceiling is accepted').toBe(true);

    for (const [value, why] of [
      ['abc', 'a non-numeric string — `Number` gives NaN, which never satisfies `>=`'],
      ['', 'empty — `Number("")` is 0, which a bare isFinite check would admit'],
      ['  ', 'whitespace — `Number("  ")` is also 0'],
      ['300000.5', 'fractional — renders back onto a command line the parser would refuse'],
      ['0x493e0', 'hex — a valid `Number` literal that no operator meant to write'],
      ['300000abc', 'trailing junk — the case `parseInt` would silently truncate to 300000'],
      ['-300000', 'negative — below the floor and meaningless as a duration'],
      [String(SUPERVISOR_IDLE_SHUTDOWN_MIN_MS - 1), 'one below the floor'],
      [String(SUPERVISOR_IDLE_SHUTDOWN_MAX_MS + 1), 'one above the ceiling — setTimeout overflows'],
      ['Infinity', 'not a safe integer'],
    ] as const) {
      const result = withWindow(value);
      expect(result.ok, `refused: ${why}`).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('--idle-shutdown-ms');
        // C4's leak class: the refusal names the FLAG, which is a constant in this module's own
        // table, and never echoes the caller-chosen value onto stderr.
        //
        // `value.length > 0` is a real guard, not a convenience: every string contains the
        // empty string, so `not.toContain('')` is unsatisfiable and would fail this arm for a
        // property it does not violate.
        if (value.length > 0) {
          expect(result.reason, 'the refusal echoes no caller bytes').not.toContain(value);
        }
      }
    }
  });
});

/* ========================================================================= */
/* E. The production model cache is never the thing a test mutates           */
/* ========================================================================= */

describe('CP-063 §7.2a — the copied closure, and the untouched original', () => {
  test.skipIf(!IS_WINDOWS)('fp16 absence guard rejects an actual-root member despite an empty old nested root', () => {
    const calibrationRoot = join(ROOT, 'absence calibration');
    const model = 'nomic-ai/nomic-embed-text-v1.5';
    const file = join(calibrationRoot, model, 'onnx', 'model_fp16.onnx');
    mkdirSync(join(calibrationRoot, model, 'onnx'), { recursive: true });
    expect(() => expectCpuRootHasNoFp16(calibrationRoot)).not.toThrow();
    writeFileSync(file, new Uint8Array([1]));
    expect(existsSync(join(calibrationRoot, 'sams', 'models', model, 'onnx', 'model_fp16.onnx'))).toBe(false);
    try { expect(() => expectCpuRootHasNoFp16(calibrationRoot)).toThrow(); }
    finally { rmSync(file); }
  });
  /**
   * A1's discipline, applied to the staging this file added: **copy, never link**, so the
   * production cache is read and nothing else. Digests are taken over exactly the four files
   * staging copies — a directory walk would also cover `onnx/model_fp16.onnx`, whose
   * deliberate absence from the staged closure is a *different* property (it is what makes a
   * silent fp16 fallback fail loudly rather than quietly producing other vectors).
   */
  test.skipIf(!RUNNABLE)('the production model cache is byte-identical after every arm', () => {
    const after = sourceClosureDigests();
    expect(Object.keys(after).length, 'four CPU/q8 files are digested').toBe(4);
    expect(after, 'the production cache must be unchanged').toEqual(PRODUCTION_DIGESTS);
    expectCpuRootHasNoFp16(cpuModelsRoot());
  });
});
