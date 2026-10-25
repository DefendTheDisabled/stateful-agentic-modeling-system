/**
 * CP-063 Stage B — B1's profile route: how a requested binding reaches the worker, and what
 * refuses when it does not.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B B1 source step).
 * Frozen by: §3.5.1 (`PROFILE_BINDINGS`, the compared core, `hostLogicalProcessors` as a
 * post-load fact), §4.8 (READY), §7.2b (`launch.ts` / `worker.ts` / `worker-host.ts` rows),
 * §6 Stage-B step 6, freeze rows 3 and 4.
 *
 * ## The property this file exists to make falsifiable
 *
 * Stage A's worker constructed `NomicEmbeddingProvider('cpu')` unconditionally and took no
 * arguments. Every Stage-A assertion that the worker reported CPU was therefore satisfied by
 * a worker that **could not have reported anything else** — true by construction, and so
 * evidence of nothing. B1 makes the binding *selected*, which is what makes those assertions
 * able to fail, and this file is where each one is given a confusable negative.
 *
 * ## CPU ONLY — asserted, not merely intended
 *
 * No arm here loads WebGPU. That is a standing Stage-B condition (GPU arms are serial,
 * VRAM-gated, and run only in the user's idle window), and it is checked rather than trusted:
 * every worker this file spawns is asserted to report `executionProvider: 'cpu'` in its READY
 * frame, and the aggregate arm at the end fails if any spawned worker reported otherwise.
 * The `webgpu/fp16` binding appears only in *pure* arms that parse and format strings.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { testInterpreterProof } from '../fixtures/broker-interpreter-fixture.js';
const INTERPRETER_PROOF = await testInterpreterProof();
import { mkdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';

import { EXIT_WORKER_BAD_PROFILE } from '../../src/embedding/broker/constants.js';
import { encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import {
  MINIMAL_ENVIRONMENT_ALLOWLIST,
  buildBrokerLaunchSpec,
} from '../../src/embedding/broker/launch.js';
import { buildSupervisorArgv, parseSupervisorArguments } from '../../src/embedding/broker/supervisor.js';
import {
  PROFILE_BINDINGS,
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  WORKER_PROFILE_FLAG,
  bindingForProvider,
  parseExecutionProvider,
  buildComparedCore,
  canonicalComparedCore,
  formatProfileBinding,
  isPositiveInteger,
  parseProfileBinding,
  profileBindingsEqual,
  readHostLogicalProcessors,
  readHostLogicalProcessorsFor,
  osNameFor,
  type ComparedCore,
} from '../../src/embedding/broker/execution-profile.js';
import { parseWorkerArguments } from '../../src/embedding/broker/worker.js';
import { WORKER_MODELS_ROOT_FLAG } from '../../src/embedding/broker/constants.js';
import {
  BrokerWorkerHost,
  type SpawnedChild,
  type WorkerHostDiagnostic,
} from '../../src/embedding/broker/worker-host.js';
import type { CustodyBackend, ProcessIdentity } from '../../src/embedding/broker/custody-backend.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import {
  MODEL_CACHE_AVAILABLE,
  spawnWorkerForRefusal,
  startWorker,
  type WorkerHandle,
} from '../fixtures/embedding-broker/worker-fixture.js';

/* ========================================================================= */
/* 1. The worker's flag contract — pure, so every refusal is drivable         */
/* ========================================================================= */

describe('CP-063 B1 — parseWorkerArguments', () => {
  test('a tabled binding is accepted and carries both halves', () => {
    const r = parseWorkerArguments([WORKER_PROFILE_FLAG, 'cpu/q8',
      WORKER_MODELS_ROOT_FLAG, getCurrentIsolationLayout().xdgCacheHome]);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.binding).toEqual({ executionProvider: 'cpu', dtype: 'q8' });
  });

  test('the OTHER tabled binding parses too — the parser is not a cpu-shaped tautology', () => {
    // Purely a parse. Nothing here launches a GPU worker; this arm exists so the accept path
    // is known to admit more than one value, which is what makes the refusals below mean
    // something. A parser that only ever accepted `cpu/q8` would refuse everything else for
    // the wrong reason and every negative arm would pass vacuously.
    const r = parseWorkerArguments([WORKER_PROFILE_FLAG, 'webgpu/fp16',
      WORKER_MODELS_ROOT_FLAG, getCurrentIsolationLayout().xdgCacheHome]);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.binding).toEqual({ executionProvider: 'webgpu', dtype: 'fp16' });
  });

  test('ABSENT is a refusal, never a default — the B1 property itself', () => {
    // The confusable negative for the whole change. Stage A's worker, given exactly this
    // argv, started a CPU worker and published a CPU profile. The refusal is what makes a
    // supervisor unable to silently get a binding it did not ask for.
    const r = parseWorkerArguments([]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.reason).toContain('missing required argument');
  });

  test('an unknown flag is refused rather than ignored', () => {
    const r = parseWorkerArguments(['--cache-root', 'C:/x']);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.reason).toContain('unknown argument');
  });

  test('a missing value, and a value that is itself the flag, are both refused', () => {
    expect(parseWorkerArguments([WORKER_PROFILE_FLAG]).ok).toBe(false);
    // Without the second half of the guard this would bind a profile literally named
    // `--profile`, exactly as `parseSupervisorArguments` records for its own contract.
    expect(parseWorkerArguments([WORKER_PROFILE_FLAG, WORKER_PROFILE_FLAG]).ok).toBe(false);
  });

  test('a repeated flag is an ambiguity, not a last-wins', () => {
    const r = parseWorkerArguments([
      WORKER_PROFILE_FLAG, 'cpu/q8', WORKER_PROFILE_FLAG, 'webgpu/fp16']);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.reason).toContain('more than once');
  });

  test('an UNTABLED pair of two valid members is refused', () => {
    // `webgpu` and `q8` are each valid; the pair is not in `PROFILE_BINDINGS`. This is the
    // value a caller that resolved the dtype independently would produce, so it is the case
    // that catches a resolution mistake rather than a typo — and the one a union-only check
    // would wave through.
    const r = parseWorkerArguments([WORKER_PROFILE_FLAG, 'webgpu/q8']);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.reason).toContain('tabled');
  });

  test('malformed shapes are refused, including the ones that look close', () => {
    for (const bad of ['cpu', 'cpu/', '/q8', 'cpu/q8/extra', 'CPU/Q8', 'cpu q8', '']) {
      const r = parseWorkerArguments([WORKER_PROFILE_FLAG, bad]);
      expect(r.ok, `"${bad}" must be refused`).toBe(false);
    }
  });
});

describe('CP-063 B1 — the binding table stays the sole authority', () => {
  test('PROFILE_BINDINGS is unchanged: exactly the two Stage-A pairs', () => {
    // Freeze row 3 pins this. If a third binding is ever added, `bindingForProvider` must
    // start refusing an ambiguous provider and this arm is where that is noticed.
    expect(PROFILE_BINDINGS.map((b) => `${b.executionProvider}/${b.dtype}`).sort())
      .toEqual(['cpu/q8', 'webgpu/fp16']);
  });

  test('bindingForProvider resolves each provider to its unique tabled pair', () => {
    expect(bindingForProvider('cpu')).toEqual({ executionProvider: 'cpu', dtype: 'q8' });
    expect(bindingForProvider('webgpu')).toEqual({ executionProvider: 'webgpu', dtype: 'fp16' });
  });

  test('format and parse round-trip every tabled binding', () => {
    for (const b of PROFILE_BINDINGS) {
      const binding = { executionProvider: b.executionProvider, dtype: b.dtype };
      const parsed = parseProfileBinding(formatProfileBinding(binding));
      expect(parsed).not.toBeNull();
      expect(profileBindingsEqual(parsed!, binding)).toBe(true);
    }
  });

  test('profileBindingsEqual discriminates on BOTH halves', () => {
    // A comparison that only read the provider would pass the second of these, and the
    // host's cross-check would then accept a worker running a different dtype.
    expect(profileBindingsEqual(
      { executionProvider: 'cpu', dtype: 'q8' }, { executionProvider: 'cpu', dtype: 'q8' })).toBe(true);
    expect(profileBindingsEqual(
      { executionProvider: 'cpu', dtype: 'q8' }, { executionProvider: 'cpu', dtype: 'fp16' })).toBe(false);
    expect(profileBindingsEqual(
      { executionProvider: 'cpu', dtype: 'q8' }, { executionProvider: 'webgpu', dtype: 'q8' })).toBe(false);
  });
});

/* ========================================================================= */
/* 2. The post-load host fact (§3.5.1 Rev-42 / freeze row 4)                  */
/* ========================================================================= */

describe('CP-063 B1 — hostLogicalProcessors representation', () => {
  test('isPositiveInteger rejects each way the value can be wrong', () => {
    expect(isPositiveInteger(8)).toBe(true);
    expect(isPositiveInteger(1)).toBe(true);
    // Each of these is rejected by a DIFFERENT half of the predicate, which is why both
    // halves are present rather than one standing in for the other.
    expect(isPositiveInteger(0)).toBe(false);
    expect(isPositiveInteger(-4)).toBe(false);
    expect(isPositiveInteger(2.5)).toBe(false);
    expect(isPositiveInteger(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isPositiveInteger(Number.NaN)).toBe(false);
    expect(isPositiveInteger('8')).toBe(false);
    expect(isPositiveInteger(null)).toBe(false);
    expect(isPositiveInteger(undefined)).toBe(false);
  });

  test('readHostLogicalProcessors reads the env key exactly, and refuses rather than falling back', () => {
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '8' })).toBe(8);
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '1' })).toBe(1);
    // Absence is NOT zero and is NOT `os.cpus().length`: a fallback would publish a
    // different fact under this fact's name, and two sides comparing such numbers could
    // agree while the value ORT derived its thread count from differed.
    expect(readHostLogicalProcessors({})).toBeNull();
    // `Number.parseInt` would return 8 for both of the next two. The exact-digits guard is
    // what makes a malformed value malformed.
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '8cores' })).toBeNull();
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '8.9' })).toBeNull();
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '0' })).toBeNull();
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '-2' })).toBeNull();
    expect(readHostLogicalProcessors({ NUMBER_OF_PROCESSORS: '' })).toBeNull();
  });

  test('this host actually supplies the key — the real-process arms are not vacuous', () => {
    // Calibration for the equality arm far below. If this host had no
    // `NUMBER_OF_PROCESSORS`, the worker would refuse to start and the equality assertion
    // would never run; asserting it here means a green equality arm is a real comparison.
    expect(readHostLogicalProcessorsFor(osNameFor()!, process.env, () => cpus().length)).not.toBeNull();
  });
});

/* ========================================================================= */
/* 3. The launch contract — the binding rides scriptArgs, nothing else moves  */
/* ========================================================================= */

describe('CP-063 B1 — launch contract', () => {
  const layout = getCurrentIsolationLayout();
  const dir = join(layout.temp, 'b1-launch');
  const workDir = join(dir, 'run');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const scriptPath = join(dir, 'worker.mjs');
  Bun.write(scriptPath, '// present so the spec accepts it\n');

  test('the profile lands on the WORKER argv, after the script path', async () => {
    await Bun.write(scriptPath, '// present so the spec accepts it\n');
    const spec = buildBrokerLaunchSpec({
      scriptPath,
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: workDir,
      cacheRoot: join(dir, 'cache'),
      scriptArgs: [WORKER_PROFILE_FLAG, 'cpu/q8'],
    });
    expect(spec.ok).toBe(true);
    if (!spec.ok) throw new Error('unreachable');

    const args = spec.spec.arguments;
    const scriptIndex = args.indexOf(scriptPath);
    const flagIndex = args.indexOf(WORKER_PROFILE_FLAG);
    expect(scriptIndex).toBeGreaterThanOrEqual(0);
    // AFTER the script path is the load-bearing half: before it, Bun would read `--profile`
    // as an interpreter flag and never hand it to the worker at all.
    expect(flagIndex).toBeGreaterThan(scriptIndex);
    expect(args[flagIndex + 1]).toBe('cpu/q8');
    // The conditions flag still precedes the script, unchanged.
    // CP-093 §3.7 adds --no-env-file only to Linux's private launch.
    expect(args[process.platform === 'linux' ? 1 : 0]).toBe('--conditions=browser');
    if (process.platform === 'linux') expect(args[0]).toBe('--no-env-file');
  });

  test('the platform ENVIRONMENT is closed; Windows retains its six keys plus fixed Bun mode', async () => {
    await Bun.write(scriptPath, '// present so the spec accepts it\n');
    const spec = buildBrokerLaunchSpec({
      scriptPath,
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: workDir,
      cacheRoot: join(dir, 'cache'),
      scriptArgs: [WORKER_PROFILE_FLAG, 'cpu/q8'],
    });
    if (!spec.ok) throw new Error('unreachable');
    // CP-stm-093 A2: six existing keys plus fixed Bun mode, with no profile. The binding travels
    // on argv precisely so it does not become ambient environment state.
    expect(MINIMAL_ENVIRONMENT_ALLOWLIST).toHaveLength(7);
    expect(spec.spec.environment.BUN_BE_BUN).toBe('1');
    expect(MINIMAL_ENVIRONMENT_ALLOWLIST.map((e) => e.key)).toContain('NUMBER_OF_PROCESSORS');
    if (process.platform === 'linux') {
      // CP-093 §3.7: private roots replace global home/config/startup inputs.
      expect(Object.keys(spec.spec.environment).sort()).toEqual([
        'BUN_BE_BUN', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH', 'HOME', 'TMPDIR',
        'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
      ].sort());
      expect(spec.spec.environment.HOME).toBe(join(workDir, 'home'));
      expect(spec.spec.environment.XDG_CONFIG_HOME).toBe(join(workDir, 'config'));
      expect(spec.spec.environment.XDG_DATA_HOME).toBe(join(workDir, 'data'));
      expect(spec.spec.environment.XDG_STATE_HOME).toBe(join(workDir, 'state'));
      expect(spec.spec.environment.TMPDIR).toBe(join(workDir, 'tmp'));
      expect(spec.spec.environment.XDG_CACHE_HOME).toBe(join(dir, 'cache'));
      expect(spec.spec.environment.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe('0');
      expect(spec.spec.environment).not.toHaveProperty('NUMBER_OF_PROCESSORS');
    } else {
      for (const key of Object.keys(spec.spec.environment)) {
        expect(MINIMAL_ENVIRONMENT_ALLOWLIST.map((e) => e.key)).toContain(key);
      }
    }
    expect(JSON.stringify(spec.spec.environment)).not.toContain('profile');
  });

  test('the supervisor carries a PROVIDER; the worker\'s BINDING flag never migrates to it', () => {
    // **What this arm was written to protect, restated for the seven-flag contract.** It used
    // to read "five flags, no sixth", on the reasoning that the binding is the *worker's*
    // argument and a sixth supervisor flag "would have put it on the process that loads no
    // model". Stage B added `--execution-provider` and Phase D added `--idle-shutdown-ms`, so
    // the count has moved twice — but the property the arm actually guards did not, and it is
    // the one still asserted here:
    //
    //   the supervisor is told a PROVIDER (`cpu`), which it must gate on under §4.11.6;
    //   the worker is told a BINDING PAIR (`cpu/q8`), which only a process that loads a model
    //   needs. `WORKER_PROFILE_FLAG` on a supervisor command line is still the shortcut this
    //   arm fails on.
    //
    // The count assertions are kept exact rather than relaxed to `toBeGreaterThan`: their job
    // is to fail when the contract changes, so that a successor states the new count
    // deliberately instead of discovering it.
    const argv = buildSupervisorArgv({
      runtimeDirectory: 'R', endpoint: 'E', workerEntry: 'W', cacheRoot: 'C', buildIdentity: 'B',
      executionProvider: 'cpu', idleShutdownMs: 300_000,
    });
    expect(argv).toHaveLength(14);
    expect(argv.filter((a) => a.startsWith('--'))).toHaveLength(7);
    expect(argv).toContain('--execution-provider');

    // The distinction, both directions. The supervisor gets a bare provider …
    expect(argv[argv.indexOf('--execution-provider') + 1]).toBe('cpu');
    // … never the worker's flag, and never a `<provider>/<dtype>` pair on any supervisor flag.
    expect(argv).not.toContain(WORKER_PROFILE_FLAG);
    expect(argv.some((a) => a.includes('/'))).toBe(false);
  });

  test('the sixth flag REFUSES an untabled provider, and the refusal names no value', () => {
    // **`--execution-provider` is the one supervisor flag with a vocabulary.** The other five
    // are opaque strings this process only carries; this one is a closed union that
    // `resolveStartBinding` and the worker launch both branch on. Without a check at the
    // parse boundary the blanket cast in `parseSupervisorArguments` would mint a typed
    // `ExecutionProvider` holding a value no branch matches — surfacing later, inside the
    // worker launch, as a launch failure rather than as a command line that should never have
    // been accepted.
    const good = buildSupervisorArgv({
      runtimeDirectory: 'R', endpoint: 'E', workerEntry: 'W', cacheRoot: 'C', buildIdentity: 'B',
      executionProvider: 'cpu', idleShutdownMs: 300_000,
    });
    // POSITIVE CONTROL, both tabled providers — so a parser that refused everything would fail
    // here rather than pass the negatives below by accident.
    expect(parseSupervisorArguments(good).ok, 'cpu is accepted').toBe(true);
    const gpu = [...good];
    gpu[gpu.indexOf('--execution-provider') + 1] = 'webgpu';
    const gpuParsed = parseSupervisorArguments(gpu);
    expect(gpuParsed.ok, 'webgpu is accepted — the flag is not a CPU-only decoration').toBe(true);
    if (gpuParsed.ok) expect(gpuParsed.value.executionProvider).toBe('webgpu');

    // CONFUSABLE NEGATIVES. Each is a near-miss of an accepted value, which is what tests
    // discrimination — a parser that merely rejected obvious junk would pass a `''` check and
    // still admit every one of these.
    //   `webgpu2`  — a typo of a real provider, the case a bare substring check would admit.
    //   `CPU`      — the no-normalization rule: the table's spellings reach the compared core,
    //                so a second spelling for one binding must not exist.
    //   `cpu/q8`   — the WORKER's wire form. A valid binding string, and the single most
    //                likely wrong value to arrive here, because it is what the neighbouring
    //                flag on the other process legitimately carries.
    for (const bad of ['webgpu2', 'CPU', 'cpu/q8', 'gpu', '']) {
      const argv = [...good];
      argv[argv.indexOf('--execution-provider') + 1] = bad;
      const parsed = parseSupervisorArguments(argv);
      expect(parsed.ok, `an untabled provider is refused: ${JSON.stringify(bad)}`).toBe(false);
      // §13.1a(J): the refusal names the FLAG, never the caller's bytes. A command line is
      // readable by any same-user process, and echoing it back widens rather than diagnoses.
      if (!parsed.ok && bad !== '') expect(parsed.reason).not.toContain(bad);
    }

    // The unit under the flag, driven directly — every tabled provider round-trips, and the
    // check is derived from the table rather than restating its members.
    for (const b of PROFILE_BINDINGS) {
      expect(parseExecutionProvider(b.executionProvider)).toBe(b.executionProvider);
      expect(bindingForProvider(b.executionProvider)).not.toBeNull();
    }
  });
});

/* ========================================================================= */
/* 4. The host's READY cross-check                                           */
/* ========================================================================= */

const FAKE_SUPERVISOR_PID = 424_242;

function fakeIdentity(processId: number): ProcessIdentity {
  return { processId, createdAtMs: 1 } as unknown as ProcessIdentity;
}

/** A `SpawnedChild` whose stdout this test drives frame by frame. */
class FakeChild {
  readonly written: Uint8Array[] = [];
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  exitCode: number | null = null;

  private outController!: ReadableStreamDefaultController<Uint8Array>;
  private exitResolve!: (code: number) => void;

  readonly stdin = {
    write: (chunk: Uint8Array): number => { this.written.push(chunk); return chunk.byteLength; },
    flush: (): number => 0,
    end: (): void => { this.finish(0); },
  };

  constructor(readonly pid: number) {
    this.stdout = new ReadableStream<Uint8Array>({
      start: (c) => { this.outController = c; },
    });
    this.stderr = new ReadableStream<Uint8Array>({ start: (c) => { c.close(); } });
    this.exited = new Promise<number>((resolve) => { this.exitResolve = resolve; });
  }

  emit(bytes: Uint8Array): void { this.outController.enqueue(bytes); }

  finish(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    try { this.outController.close(); } catch { /* already closed */ }
    this.exitResolve(code);
  }

  kill(): void { this.finish(1); }
}

function stubCustody(): CustodyBackend {
  const refuse = async (): Promise<unknown> => ({ ok: false, failure: { reason: 'stub' } });
  return {
    readProcessIdentity: async (processId: number) => ({ ok: true, value: fakeIdentity(processId) }),
    adoptWorkerGeneration: async ({ processId }: { processId: number }) => ({
      ok: true,
      value: {
        worker: fakeIdentity(processId),
        ownership: { killOnOwnerRelease: 'verified' },
        terminate: async () => ({ ok: true, value: { death: 'verified', elapsedMs: 0 } }),
        dispose: async () => { /* nothing to release */ },
      },
    }),
    // Worker in the inner job, supervisor not: both predicates live, so a membership check
    // that stopped discriminating would fail the start rather than pass it.
    containsProcess: async (_tree: unknown, proc: ProcessIdentity) => ({
      ok: true,
      value: (proc as unknown as { processId: number }).processId !== FAKE_SUPERVISOR_PID,
    }),
    isProcessAlive: refuse,
    probeSupport: refuse,
    spawnCustodiedSupervisor: refuse,
    deriveTreeAddress: refuse,
    openTreeByAddress: refuse,
    serializeIdentity: refuse,
    verifyRecordedIdentity: refuse,
    acquireElectionLease: refuse,
  } as unknown as CustodyBackend;
}

interface Rig {
  readonly host: BrokerWorkerHost;
  readonly children: FakeChild[];
  readonly events: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
  /** Every argv the host actually handed the spawn seam, in order. */
  readonly commandLines: string[][];
}

const rigs: Rig[] = [];

function makeRig(name: string, provider: 'cpu' | 'webgpu' = 'cpu'): Rig {
  const layout = getCurrentIsolationLayout();
  const dir = join(layout.temp, `b1 rig ${name}`);
  const run = join(dir, 'run');
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const entry = join(dir, 'worker.mjs');
  // `buildBrokerLaunchSpec` requires an existing absolute script path even though this rig
  // never creates a process.
  Bun.write(entry, '// never executed by this rig\n');

  const children: FakeChild[] = [];
  const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  const commandLines: string[][] = [];
  let nextPid = FAKE_SUPERVISOR_PID + 1;

  const host = new BrokerWorkerHost(
    {
      workerEntry: entry,
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: run,
      cacheRoot: join(dir, 'cache'),
      executionProvider: provider,
      readyDeadlineMs: 15_000,
      nestingFailureKillGraceMs: 250,
    },
    {
      custody: stubCustody(),
      outerTree: null,
      supervisorIdentity: fakeIdentity(FAKE_SUPERVISOR_PID),
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { events.push({ event, detail }); },
      spawn: (params) => {
        // Recorded, because "the host passes the profile" is a claim about THIS argv, not
        // about what `buildBrokerLaunchSpec` is capable of producing when called directly.
        commandLines.push([...params.commandLine]);
        const child = new FakeChild(nextPid);
        nextPid += 1;
        children.push(child);
        return child as unknown as SpawnedChild;
      },
    },
  );

  const rig: Rig = { host, children, events, commandLines };
  rigs.push(rig);
  return rig;
}

afterAll(async () => {
  for (const rig of rigs) {
    try { await rig.host.stop(); } catch { /* best effort */ }
    for (const c of rig.children) c.finish(0);
  }
});

async function waitFor(predicate: () => boolean, budgetMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => { setTimeout(r, 5); });
  }
  return predicate();
}

function coreFor(provider: 'cpu' | 'webgpu', dtype: 'q8' | 'fp16'): ComparedCore {
  return buildComparedCore({
    model: 'nomic-ai/nomic-embed-text-v1.5',
    modelArtifactManifest: 'sha256:aa',
    tokenizerArtifactManifest: 'sha256:bb',
    queryPrefix: 'search_query: ',
    documentPrefix: 'search_document: ',
    pooling: 'mean',
    normalize: true,
    dimensions: 768,
    dtype,
    executionProvider: provider,
    sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
    transformersVersion: '4.0.1',
    onnxruntimeVersion: '1.24.3',
    os: 'windows',
    arch: 'x64',
  });
}

/**
 * Build READY bytes from an arbitrary wire object.
 *
 * **`unknown` rather than `ComparedCore`, and that is the threat model rather than a
 * convenience.** The host is validating a frame that arrived from another process; it cannot
 * assume the sender built its core through `buildComparedCore`. Typing this parameter as a
 * validly-constructed core would restrict these arms to payloads the local builder is willing
 * to produce — and the builder refuses untabled pairs outright (see the dtype arm below),
 * which would have made the most important negative unreachable.
 */
function readyBytes(core: unknown, runtimeFacts: unknown): Uint8Array {
  return encodeResponseFrame(JSON.stringify({
    status: 'ready',
    executionProfile: core,
    canonicalProfile: canonicalComparedCore(core as ComparedCore),
    runtimeFacts,
  }));
}

const GOOD_FACTS = { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: 8 };

/** Spawn one generation, wait for `go`, then hand it the READY bytes the arm chose. */
async function driveReady(rig: Rig, ready: Uint8Array): Promise<{ started: Promise<void> }> {
  const index = rig.children.length;
  const started = rig.host.ensureStarted();
  // A floating rejection would surface as an unhandled error rather than as this arm's
  // assertion; each caller awaits it explicitly below.
  started.catch(() => { /* asserted by the caller */ });

  expect(await waitFor(() => rig.children.length > index)).toBe(true);
  const child = rig.children[index]!;
  expect(await waitFor(() => child.written.length >= 1)).toBe(true);
  child.emit(ready);
  return { started };
}

describe('CP-063 B1 — the host refuses a worker that is not the one it asked for', () => {
  test('the HOST puts the profile on the argv it actually spawns with', async () => {
    // Distinct from the launch-contract arm above, which calls `buildBrokerLaunchSpec`
    // directly and therefore proves only that the spec *can* carry `scriptArgs`. This one
    // reads the argv the host handed its spawn seam, which is the claim that fails if the
    // host stops passing them — the arm the direct-spec test cannot make.
    const rig = makeRig('argv');
    const { started } = await driveReady(rig, readyBytes(coreFor('cpu', 'q8'), GOOD_FACTS));
    await started;

    expect(rig.commandLines).toHaveLength(1);
    const argv = rig.commandLines[0]!;
    const flagIndex = argv.indexOf(WORKER_PROFILE_FLAG);
    expect(flagIndex, 'the host must pass --profile to the worker').toBeGreaterThan(0);
    expect(argv[flagIndex + 1]).toBe('cpu/q8');
    const rootIndex = argv.indexOf(WORKER_MODELS_ROOT_FLAG);
    expect(rootIndex).toBeGreaterThan(flagIndex);
    expect(argv[rootIndex + 1]).toBe(join(getCurrentIsolationLayout().temp, 'b1 rig argv', 'cache'));
    const parsed = parseWorkerArguments(argv.slice(flagIndex));
    expect(parsed.ok).toBe(true);
    // Interpreter first, then the conditions flag, then the entry, then our args.
    expect(argv.indexOf('--conditions=browser')).toBeLessThan(flagIndex);
  }, 30_000);

  test('a webgpu-requesting HOST would ask for webgpu/fp16 — the argv is not hardcoded cpu', async () => {
    // No process is created by this rig, so nothing here loads a GPU: the assertion is about
    // the string the host would spawn with. Without it, every argv arm in this file is
    // satisfied by a host that hardcodes `cpu/q8`, and the resolution through
    // `bindingForProvider` would be established by nothing.
    const rig = makeRig('argv-gpu', 'webgpu');
    const index = rig.children.length;
    const started = rig.host.ensureStarted();
    started.catch(() => { /* never reaches READY; asserted below */ });
    expect(await waitFor(() => rig.children.length > index)).toBe(true);

    const argv = rig.commandLines[0]!;
    const flagIndex = argv.indexOf(WORKER_PROFILE_FLAG);
    expect(argv[flagIndex + 1]).toBe('webgpu/fp16');

    // Leave nothing running: this generation is abandoned deliberately.
    rig.children[index]!.finish(0);
    await started.catch(() => { /* expected */ });
  }, 30_000);

  test('CONFUSABLE POSITIVE — a matching binding with a valid host fact is ACCEPTED', async () => {
    // First, because every refusal below is uninterpretable without it: a host that rejected
    // everything would pass all the negative arms and establish nothing.
    const rig = makeRig('accept');
    const { started } = await driveReady(rig, readyBytes(coreFor('cpu', 'q8'), GOOD_FACTS));
    await started;
    expect(rig.host.state()).toBe('ready');
    expect(rig.host.generation()).not.toBeNull();
    expect(rig.host.executionProfile()?.executionProvider).toBe('cpu');
    expect(rig.events.map((e) => e.event)).toContain('worker_ready');
    expect(rig.events.map((e) => e.event)).not.toContain('worker_binding_mismatch');
  }, 30_000);

  test('a READY reporting a binding the host did not request is REFUSED', async () => {
    const rig = makeRig('mismatch'); // requests cpu
    const { started } = await driveReady(rig, readyBytes(coreFor('webgpu', 'fp16'), GOOD_FACTS));
    await expect(started).rejects.toThrow();

    const events = rig.events.map((e) => e.event);
    expect(events).toContain('worker_binding_mismatch');
    // Fails CLOSED: no generation installed, nothing advertised, and the start was unwound.
    expect(rig.host.generation()).toBeNull();
    expect(rig.host.executionProfile()).toBeNull();
    expect(events).toContain('worker_start_unwound');

    // The detail names both sides, so a diagnosis does not need the source to say which way
    // the disagreement ran.
    const detail = rig.events.find((e) => e.event === 'worker_binding_mismatch')?.detail ?? '';
    expect(detail).toContain('requested=cpu/q8');
    expect(detail).toContain('reported=webgpu/fp16');
  }, 30_000);

  test('a DTYPE-only disagreement is caught — the check is not provider-only', async () => {
    // `cpu/fp16` shares the provider the host requested. A cross-check that compared only
    // `executionProvider` would accept this and let a worker on a different quantization
    // publish a profile the client then matches.
    //
    // **The core is mutated on the wire rather than built, because it CANNOT be built.**
    // `buildComparedCore` derives `batchCompositionDependent` from `PROFILE_BINDINGS` and
    // throws on an untabled pair, so `coreFor('cpu', 'fp16')` raises rather than returning —
    // measured, and it is a second line of defence worth naming: a worker running this
    // codebase cannot construct an untabled core at all. This arm therefore models the case
    // that remains reachable, a peer that puts an inconsistent binding on the wire, which is
    // precisely what the host must not take on trust.
    expect(() => coreFor('cpu', 'fp16'))
      .toThrow('invalid provider/dtype binding: cpu/fp16');

    const rig = makeRig('dtype');
    const wireCore = { ...coreFor('cpu', 'q8'), dtype: 'fp16' };
    const { started } = await driveReady(rig, readyBytes(wireCore, GOOD_FACTS));
    await expect(started).rejects.toThrow();

    const detail = rig.events.find((e) => e.event === 'worker_binding_mismatch')?.detail ?? '';
    expect(detail).toContain('requested=cpu/q8');
    expect(detail).toContain('reported=cpu/fp16');
    expect(rig.host.generation()).toBeNull();
  }, 30_000);
});

describe('CP-063 B1 — hostLogicalProcessors is validated strictly at READY', () => {
  // Each of these is refused as an INVALID READY rather than as a binding mismatch, and the
  // arms assert that distinction: the two refusals mean different things, and a host that
  // reported one for the other would send a diagnosis the wrong way.
  const badFacts: Array<[string, unknown]> = [
    ['absent', { nativeInferenceBuild: { resolution: 'manifest_resolved' } }],
    ['zero', { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: 0 }],
    ['fractional', { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: 2.5 }],
    ['a string', { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: '8' }],
    ['negative', { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: -1 }],
    ['null nativeInferenceBuild', { nativeInferenceBuild: null, hostLogicalProcessors: 8 }],
  ];

  for (const [label, facts] of badFacts) {
    test(`READY with ${label} is refused, and NOT as a binding mismatch`, async () => {
      const rig = makeRig(`facts-${label.replace(/[^a-z]/gu, '')}`);
      const { started } = await driveReady(rig, readyBytes(coreFor('cpu', 'q8'), facts));
      await expect(started).rejects.toThrow();
      expect(rig.host.generation()).toBeNull();
      const events = rig.events.map((e) => e.event);
      expect(events).not.toContain('worker_binding_mismatch');
      expect(events).toContain('worker_start_unwound');
    }, 30_000);
  }
});

/* ========================================================================= */
/* 5. The real worker — the route, end to end                                */
/* ========================================================================= */

const REAL = MODEL_CACHE_AVAILABLE ? describe : describe.skip;

/** Every READY a real worker in this file produced, for the aggregate CPU-only assertion. */
const observedProviders: string[] = [];

REAL('CP-063 B1 — the real worker honours the requested binding', () => {
  let worker: WorkerHandle | null = null;

  afterAll(async () => { if (worker !== null) await worker.close(); });

  test('the requested profile reaches the worker and is echoed in READY', async () => {
    worker = await startWorker({ profileArgs: [WORKER_PROFILE_FLAG, 'cpu/q8'] });
    const core = worker.ready.executionProfile;
    observedProviders.push(core.executionProvider);

    expect(core.executionProvider).toBe('cpu');
    expect(core.dtype).toBe('q8');
    // The canonical string the client compares must be the one derived from that core.
    expect(worker.ready.canonicalProfile).toBe(canonicalComparedCore(core));
    // Freeze row 4: both session options remain declared `runtime_default` on this binding.
    expect(core.sessionOptions.graphOptimizationLevel.mode).toBe('runtime_default');
    expect(core.sessionOptions.intraOpNumThreads.mode).toBe('runtime_default');
  }, 240_000);

  test('hostLogicalProcessors equals the fact this OS defines on both sides', async () => {
    expect(worker, 'the previous arm must have started a worker').not.toBeNull();
    const parentValue = readHostLogicalProcessorsFor(osNameFor()!, process.env, () => cpus().length);
    // A throw rather than `!`: a non-null assertion would silence the compiler and then
    // compare the worker's value against `null`, reporting a parity mismatch when the real
    // fact is that this host has no `NUMBER_OF_PROCESSORS`. Those are different diagnoses.
    if (parentValue === null) {
      throw new Error('NUMBER_OF_PROCESSORS is absent on this host; the calibration arm above should have caught it');
    }
    // Exact equality, per freeze row 4. The child receives the key through the isolated
    // child environment's inherited-key set, so this is a real comparison of two processes'
    // views rather than a constant compared with itself.
    expect(worker!.ready.runtimeFacts.hostLogicalProcessors).toBe(parentValue);
    console.error(`[cp093 CPU fact] source=${osNameFor() === 'linux' ? 'os.cpus' : 'NUMBER_OF_PROCESSORS'} parent=${parentValue} worker=${worker!.ready.runtimeFacts.hostLogicalProcessors}`);
    expect(isPositiveInteger(worker!.ready.runtimeFacts.hostLogicalProcessors)).toBe(true);
  }, 60_000);
});

REAL('CP-063 B1 — the real worker refuses a command line it cannot serve', () => {
  test('NO profile argument: refusal with a defined class, and no protocol bytes', async () => {
    // **The confusable negative for the whole B1 change.** This exact argv is what Stage A's
    // worker ran with, and it started a CPU worker that published a CPU profile. If a default
    // were reintroduced anywhere on the path, this arm would see exit 0 or a READY frame.
    const r = await spawnWorkerForRefusal([]);
    expect(r.exitCode).toBe(EXIT_WORKER_BAD_PROFILE);
    // It exits BEFORE reserving stdout, so the protocol channel must be untouched. A refusal
    // that wrote frames first would be a different behaviour wearing the same exit code.
    expect(r.stdoutBytes).toBe(0);
    expect(r.stderr).toContain('missing required argument');
  }, 90_000);

  test('an UNTABLED pair is refused by the real worker, not silently accepted', async () => {
    const r = await spawnWorkerForRefusal([WORKER_PROFILE_FLAG, 'webgpu/q8']);
    expect(r.exitCode).toBe(EXIT_WORKER_BAD_PROFILE);
    expect(r.stdoutBytes).toBe(0);
  }, 90_000);

  test('an unknown flag is refused', async () => {
    const r = await spawnWorkerForRefusal(['--cache-root', 'C:/x']);
    expect(r.exitCode).toBe(EXIT_WORKER_BAD_PROFILE);
    expect(r.stdoutBytes).toBe(0);
  }, 90_000);

  test('the refusal class is DISTINCT from the ordinary startup-fatal class', async () => {
    // Discrimination, not tidiness. If a bad command line shared `EXIT_WORKER_FATAL`, this
    // file's refusal arms would be satisfied by a worker that accepted the argv and then
    // failed to load a model — the ordinary outcome on a host with no staged closure, and
    // therefore exactly the confusable case.
    const { EXIT_WORKER_FATAL, EXIT_WORKER_PROTOCOL, EXIT_TERMINAL_GUARD } =
      await import('../../src/embedding/broker/constants.js');
    expect(EXIT_WORKER_BAD_PROFILE).not.toBe(EXIT_WORKER_FATAL);
    expect(EXIT_WORKER_BAD_PROFILE).not.toBe(EXIT_WORKER_PROTOCOL);
    expect(EXIT_WORKER_BAD_PROFILE).not.toBe(EXIT_TERMINAL_GUARD);
  });
});

describe('CP-063 B1 — no arm in this file loaded WebGPU', () => {
  test('every real worker spawned here reported the CPU binding', () => {
    // Asserted rather than intended. Stage B runs GPU arms serially, VRAM-gated, in the
    // user's idle window; this file is not that, and a `webgpu` value here would mean an arm
    // reached the GPU outside that protocol.
    if (!MODEL_CACHE_AVAILABLE) {
      expect(observedProviders).toHaveLength(0);
      return;
    }
    expect(observedProviders.length).toBeGreaterThan(0);
    for (const p of observedProviders) expect(p).toBe('cpu');
  });
});
