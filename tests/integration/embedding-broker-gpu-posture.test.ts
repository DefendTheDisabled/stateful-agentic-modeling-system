/**
 * CP-063 §4.10 / §4.11.6 — the GPU posture switch and the replacement gate it made due.
 *
 * ## What these arms establish, and why the gate exists at all
 *
 * B2 measured GPU memory release after the custody kill on 2026-09-04 (evidence §B2, run
 * `2026-09-04a`), so `initialGenerations()` now starts `allowed` rather than `blocked`. That
 * one flag is the whole switch — but flipping it alone would have been unsafe, because
 * §4.10's GPU-posture condition **on replacement** was documented at `supervisor.ts` as
 * deliberately unwritten *"against a profile that cannot occur."* B1 made that profile occur.
 * Without the gate, a crashed GPU worker would retry on the GPU bounded only by
 * `WORKER_REPLACEMENT_BOUND` — three GPU starts where §4.10 permits one.
 *
 * ## Why these are stub-driven and touch no GPU
 *
 * The gate is a decision, not a device interaction: it reads which provider the host would
 * launch and decides which the replacement uses. Driving it needs a host that *reports* a
 * binding, not one that holds a device. Every arm here runs on any platform, in milliseconds,
 * with no process and no GPU — which is also what makes the negative arms honest, since a
 * GPU-gated arm that silently skips proves nothing.
 *
 * ## The discriminating structure
 *
 * Each arm pairs its positive with the confusable negative that separates it. The three
 * decision outcomes emit three distinct diagnostics, so an arm cannot pass by observing the
 * wrong one — and the CPU control proves the gate is transparent to the ordinary bounded rule
 * rather than merely absent.
 */

import { describe, expect, test } from 'bun:test';
import { testInterpreterProof } from '../fixtures/broker-interpreter-fixture.js';
const INTERPRETER_PROOF = await testInterpreterProof();
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  GPU_REPLACEMENT_RETRY_ALLOWANCE,
  WORKER_REPLACEMENT_BOUND,
} from '../../src/embedding/broker/constants.js';
import {
  initialGenerations,
  reconcilePriorGeneration,
  type FailureBoundConfig,
  type GenerationsRecord,
} from '../../src/embedding/broker/failure-record.js';
import {
  Supervisor,
  resolveStartBinding,
  type SupervisorDiagnostic,
  type WorkerHost,
} from '../../src/embedding/broker/supervisor.js';
import {
  BrokerWorkerHost,
  type SpawnedChild,
  type WorkerHostDiagnostic,
} from '../../src/embedding/broker/worker-host.js';
import type { ChannelAdapter } from '../../src/embedding/broker/adapter.js';
import type {
  CustodyBackend,
  ProcessIdentity,
  ProcessLiveness,
} from '../../src/embedding/broker/custody-backend.js';
import type { ExecutionProvider } from '../../src/embedding/broker/execution-profile.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';

const GENERATION = 'a'.repeat(32);
const PROFILE = { executionProvider: 'cpu', dtype: 'q8' } as never;

/**
 * A channel that throws on every member.
 *
 * These arms never call `Supervisor.start()`, so the channel is unreachable — and this makes
 * that an **enforced** property rather than an assumption. A silently-inert fake would let a
 * future arm reach the channel and pass on fake behaviour; this one fails loudly instead.
 */
function throwingChannel(): ChannelAdapter {
  const boom = (): never => { throw new Error('these arms must not reach the channel'); };
  return new Proxy({} as ChannelAdapter, { get: () => boom });
}

interface GateRig {
  readonly supervisor: Supervisor;
  readonly events: SupervisorDiagnostic[];
  /** Every provider the stub host was asked to start with, in order. */
  readonly starts: ExecutionProvider[];
  /** Fire the host's unexpected-death notification. */
  fire(): void;
  /** Move the supervisor's clock. */
  advance(ms: number): void;
}

/**
 * A supervisor wired to a stub host that reports a binding and records what it is asked to
 * start.
 *
 * `blockGpuProfile()` flips the reported provider to `cpu`, which is exactly what the real
 * `BrokerWorkerHost` does — the gate's correctness depends on the host holding one source of
 * truth for the next start, so a stub that ignored the call would test a different system.
 */
function makeGateRig(options: {
  readonly provider: ExecutionProvider;
  readonly gpuPostureAtStart?: 'blocked' | 'allowed';
  readonly gpuRetryWindowMs?: number;
  readonly replacementBound?: number;
  /** When set, every `ensureStarted` rejects — drives the bound-exhaustion path. */
  readonly startAlwaysFails?: boolean;
  readonly deathVerified?: boolean;
}): GateRig {
  const events: SupervisorDiagnostic[] = [];
  const starts: ExecutionProvider[] = [];
  let provider: ExecutionProvider = options.provider;
  let clock = 1_000_000;
  const captured: { fire: (() => void) | null } = { fire: null };

  const host: WorkerHost = {
    state: () => 'ready',
    generation: () => GENERATION,
    executionProfile: () => PROFILE,
    runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
    executionProvider: () => provider,
    blockGpuProfile: () => { provider = 'cpu'; },
    ensureStarted: async () => {
      starts.push(provider);
      if (options.startAlwaysFails === true) throw new Error('start failed');
    },
    onUnexpectedDeath: (handler) => { captured.fire = handler; },
    dispatch: async () => ({ status: 'ok', generation: GENERATION, vectors: [new Float32Array(768)] }),
    terminate: async () => ({
      terminated: options.deathVerified !== false,
      deathVerified: options.deathVerified !== false,
    }),
  };

  const supervisor = new Supervisor(
    {
      runtimeDirectory: 'unused-by-these-arms',
      endpoint: 'unused-by-these-arms',
      buildIdentity: 'sams-test',
      singletonScope: null,
      gpuPostureAtStart: options.gpuPostureAtStart ?? 'allowed',
      gpuRetryWindowMs: options.gpuRetryWindowMs,
      replacementBound: options.replacementBound,
    },
    {
      channel: throwingChannel(),
      worker: host,
      nowMs: () => clock,
      diagnostic: (event) => { events.push(event); },
    },
  );

  // Arrival calibration: the supervisor registers this in its constructor. If it did not, every
  // "the gate did X" assertion below would be vacuously unreached.
  expect(captured.fire, 'the supervisor must register a death handler at construction').not.toBeNull();

  return {
    supervisor,
    events,
    starts,
    fire: () => { captured.fire?.(); },
    advance: (ms: number) => { clock += ms; },
  };
}

/** Let the un-awaited `declareWorkerDead` chain settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/* ------------------------------------------------------------------------- */
/* 1. The switch itself                                                       */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.6 — the B2 switch', () => {
  test('a fresh generations record permits a GPU worker', () => {
    // The switch. Before B2 this was `blocked`.
    expect(initialGenerations().gpuPosture).toBe('allowed');
  });

  test('CONTROL — a prior `gpu_context_lost` still latches the posture back to blocked', () => {
    const config: FailureBoundConfig = { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 };
    // Start from the NEW initial value, so this arm shows the latch still bites after the
    // switch rather than merely preserving an already-blocked record.
    const open: GenerationsRecord = { ...initialGenerations(), generationsOpened: 1 };
    expect(open.gpuPosture).toBe('allowed');

    const lost = reconcilePriorGeneration(
      open,
      { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'gpu_context_lost' } as never },
      2_000_000,
      config,
    );
    expect(lost.priorClass).toBe('gpu_context_lost');
    expect(lost.record.gpuPosture, 'device loss must still block').toBe('blocked');
    // …and without counting a failure, which is the consequence §4.11.5 assigns that class.
    expect(lost.record.failureCount).toBe(0);

    // The confusable negative: an ORDINARY unclean death must NOT block the posture. Without
    // this, an implementation that blocked on every death would pass the positive above.
    const unclean = reconcilePriorGeneration(open, { status: 'absent' }, 2_000_000, config);
    expect(unclean.priorClass).toBe('unclean');
    expect(unclean.record.gpuPosture, 'an ordinary crash is not device loss').toBe('allowed');
    expect(unclean.record.failureCount).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* 2. The replacement gate — §4.10's one-retry rule                           */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.10 — the GPU replacement gate', () => {
  test('the first GPU death is replaced ON THE GPU — §4.10\u2019s one retry', async () => {
    const rig = makeGateRig({ provider: 'webgpu' });
    rig.fire();
    await settle();

    expect(rig.events).toContain('gpu_replacement_retried');
    expect(rig.events).not.toContain('gpu_posture_latched');
    expect(rig.starts, 'the replacement must be started on the GPU').toEqual(['webgpu']);
    expect(rig.supervisor.durableExitClass(), 'one death records nothing durable').toBeNull();
  });

  test('the SECOND GPU death in the window latches the posture and starts CPU', async () => {
    const rig = makeGateRig({ provider: 'webgpu' });

    rig.fire();
    await settle();
    expect(rig.starts).toEqual(['webgpu']);

    // Second death, inside the window (the clock has not moved).
    rig.fire();
    await settle();

    expect(rig.events).toContain('gpu_posture_latched');
    expect(rig.starts, 'the second replacement must be CPU').toEqual(['webgpu', 'cpu']);
    expect(
      rig.supervisor.durableExitClass(),
      'the latch must reach the next elector through the exit marker',
    ).toBe('gpu_context_lost');

    // And it stays latched: a third death does not return to the GPU.
    rig.fire();
    await settle();
    expect(rig.starts).toEqual(['webgpu', 'cpu', 'cpu']);
  });

  test('a GPU death under a posture ALREADY blocked replaces on CPU with no retry', async () => {
    // Reachable only via §4.11.6's explicit `userAuthorizedGpu`, which permits the START.
    const rig = makeGateRig({ provider: 'webgpu', gpuPostureAtStart: 'blocked' });
    rig.fire();
    await settle();

    expect(rig.events).toContain('gpu_replacement_refused');
    expect(rig.events, 'no retry is consumed on this arm').not.toContain('gpu_replacement_retried');
    expect(rig.events).not.toContain('gpu_posture_latched');
    expect(rig.starts).toEqual(['cpu']);
    // Nothing durable: the record already says `blocked`.
    expect(rig.supervisor.durableExitClass()).toBeNull();
  });

  test('the window EXPIRES — a GPU death after it gets the retry again', async () => {
    const windowMs = 10_000;
    const rig = makeGateRig({ provider: 'webgpu', gpuRetryWindowMs: windowMs });

    rig.fire();
    await settle();
    expect(rig.starts).toEqual(['webgpu']);

    // Past the window: the count resets, so this is a FIRST death again.
    rig.advance(windowMs + 1);
    rig.fire();
    await settle();

    expect(rig.starts, 'an expired window restores the allowance').toEqual(['webgpu', 'webgpu']);
    expect(rig.events).not.toContain('gpu_posture_latched');
    expect(rig.supervisor.durableExitClass()).toBeNull();
  });

  test('CONTROL — inside the window, the same two deaths DO latch', async () => {
    // The confusable negative for the arm above. Identical except the clock does not move, so
    // it discriminates "the window expired" from "the count never increments."
    const rig = makeGateRig({ provider: 'webgpu', gpuRetryWindowMs: 10_000 });
    rig.fire();
    await settle();
    rig.advance(10_000); // exactly AT the window, not past it — the boundary is `>`
    rig.fire();
    await settle();

    expect(rig.starts).toEqual(['webgpu', 'cpu']);
    expect(rig.events).toContain('gpu_posture_latched');
  });

  test('CONTROL — a CPU worker death never reaches the gate', async () => {
    const rig = makeGateRig({ provider: 'cpu' });
    rig.fire();
    await settle();

    // The ordinary bounded rule, unchanged. If the gate leaked into the CPU path, one of these
    // three would fire and every landed CPU replacement arm would be asserting new behaviour.
    expect(rig.events).not.toContain('gpu_replacement_retried');
    expect(rig.events).not.toContain('gpu_posture_latched');
    expect(rig.events).not.toContain('gpu_replacement_refused');
    expect(rig.events).toContain('worker_replacement_started');
    expect(rig.starts).toEqual(['cpu']);
    expect(rig.supervisor.durableExitClass()).toBeNull();
  });

  test('CONTROL — an unverified death still licenses no replacement (DD-10 over the gate)', async () => {
    const rig = makeGateRig({ provider: 'webgpu', deathVerified: false });
    rig.fire();
    await settle();

    // DD-10 refuses BEFORE the gate is reached, so no posture decision is made at all.
    expect(rig.starts, 'DD-10: unverified death never licenses replacement').toEqual([]);
    expect(rig.events).not.toContain('gpu_replacement_retried');
    expect(rig.events).not.toContain('gpu_posture_latched');
    expect(rig.events).toContain('worker_unavailable');
  });

  test('the replacement bound still applies across both providers', async () => {
    const rig = makeGateRig({ provider: 'webgpu', startAlwaysFails: true });
    rig.fire();
    await settle();

    // One episode, `WORKER_REPLACEMENT_BOUND` attempts — all on the GPU, because the gate runs
    // once per DEATH, not once per attempt.
    expect(rig.starts.length, 'the bound counts attempts, and the gate does not multiply it')
      .toBe(WORKER_REPLACEMENT_BOUND);
    expect(rig.events).toContain('worker_unavailable');

    // Precedence: `failure_bound_reached` outranks the posture latch, because it carries the
    // cooldown. Stated as a residual in `durableExitClass`.
    expect(rig.supervisor.durableExitClass()).toBe('failure_bound_reached');
  });

  test('the allowance constant is what the gate actually spends', () => {
    // Guards the arms above against a silently retuned constant: they assert "one GPU start
    // then CPU", which is only §4.10's rule while the allowance is 1.
    expect(GPU_REPLACEMENT_RETRY_ALLOWANCE).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* 3. `unanswerable` is retried to a deadline — the defect B2 found           */
/* ------------------------------------------------------------------------- */

/**
 * A custody backend whose adoption fails (forcing the host's `killChild` path) and whose
 * liveness answers `unanswerable` for a scripted number of readings before settling.
 *
 * That transient is real and measured: B2 observed `isProcessAlive` returning `unanswerable`
 * for ~29 ms — four readings — after `TerminateJobObject`, because the caller still holds a
 * handle so `OpenProcess` succeeds on a process mid-teardown.
 */
function livenessCustody(script: {
  readonly unanswerableReadings: number;
  readonly thenValue: ProcessLiveness;
}): { backend: CustodyBackend; readings: () => number } {
  let reads = 0;
  const refuse = async (): Promise<unknown> => ({ ok: false, failure: { reason: 'stub' } });
  const backend = {
    readProcessIdentity: async (processId: number) => ({
      ok: true,
      value: { processId, createdAtMs: 1 } as unknown as ProcessIdentity,
    }),
    // Fails, so `startGeneration` unwinds through `killChild` — the one production consumer
    // of `isProcessAlive`.
    adoptWorkerGeneration: refuse,
    isProcessAlive: async () => {
      reads += 1;
      return {
        ok: true,
        value: reads <= script.unanswerableReadings ? 'unanswerable' : script.thenValue,
      };
    },
    containsProcess: refuse,
    probeSupport: refuse,
    spawnCustodiedSupervisor: refuse,
    deriveTreeAddress: refuse,
    openTreeByAddress: refuse,
    serializeIdentity: refuse,
    verifyRecordedIdentity: refuse,
    acquireElectionLease: refuse,
  } as unknown as CustodyBackend;
  return { backend, readings: () => reads };
}

class DeadChild {
  readonly written: Uint8Array[] = [];
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  exitCode: number | null = 0;
  readonly stdin = {
    write: (c: Uint8Array): number => c.byteLength,
    flush: (): number => 0,
    end: (): void => { /* nothing */ },
  };
  constructor(readonly pid: number) {
    this.stdout = new ReadableStream<Uint8Array>({ start: (c) => { c.close(); } });
    this.stderr = new ReadableStream<Uint8Array>({ start: (c) => { c.close(); } });
    this.exited = Promise.resolve(0);
  }
  kill(): void { /* already gone */ }
}

async function runKillPath(script: {
  readonly unanswerableReadings: number;
  readonly thenValue: ProcessLiveness;
  readonly livenessVerificationMs?: number;
}): Promise<{ events: Array<{ event: WorkerHostDiagnostic; detail?: string }>; readings: number }> {
  const layout = getCurrentIsolationLayout();
  const dir = join(layout.temp, `gpu-posture-liveness-${script.unanswerableReadings}-${script.thenValue}`);
  mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 });
  const entry = join(dir, 'worker.mjs');
  await Bun.write(entry, '// never executed by this rig\n');

  const custody = livenessCustody(script);
  const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];

  const host = new BrokerWorkerHost(
    {
      workerEntry: entry,
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: join(dir, 'run'),
      cacheRoot: join(dir, 'cache'),
      executionProvider: 'cpu',
      readyDeadlineMs: 5_000,
      nestingFailureKillGraceMs: 10,
      livenessVerificationMs: script.livenessVerificationMs ?? 5_000,
    },
    {
      custody: custody.backend,
      outerTree: null,
      supervisorIdentity: { processId: 424_242, createdAtMs: 1 } as unknown as ProcessIdentity,
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { events.push({ event, detail }); },
      spawn: () => new DeadChild(999_001) as unknown as SpawnedChild,
    },
  );

  await expect(host.ensureStarted()).rejects.toThrow(/adoption failed/);
  return { events, readings: custody.readings() };
}

describe('CP-063 §4.11.3 — `unanswerable` liveness is retried, not taken as settled', () => {
  test('a transient `unanswerable` after the kill resolves to VERIFIED death', async () => {
    // B2's exact shape: the first readings are unanswerable because a handle is still held,
    // then the process reads dead.
    const { events, readings } = await runKillPath({ unanswerableReadings: 4, thenValue: 'dead' });

    const names = events.map((e) => e.event);
    expect(readings, 'the transient must actually have been re-read').toBeGreaterThan(1);
    expect(names, 'a worker that DID die must not be reported unverified').not.toContain('worker_death_unverified');
    expect(names).toContain('worker_terminated');
  });

  test('CONTROL — a STANDING `unanswerable` still reports the death unverified', async () => {
    // The confusable negative. Without it, an implementation that simply reported `dead`
    // whenever it saw `unanswerable` would pass the arm above — collapsing uncertainty into
    // death, which is exactly what §4.11.3 forbids.
    const { events, readings } = await runKillPath({
      unanswerableReadings: Number.MAX_SAFE_INTEGER,
      thenValue: 'dead',
      livenessVerificationMs: 120,
    });

    const names = events.map((e) => e.event);
    expect(readings, 'the bound must be spent retrying, not spent on one read').toBeGreaterThan(1);
    expect(names).toContain('worker_death_unverified');
    expect(names).not.toContain('worker_terminated');
  });

  test('CONTROL — a process reading ALIVE after the kill is never called dead', async () => {
    const { events } = await runKillPath({ unanswerableReadings: 2, thenValue: 'alive' });
    const names = events.map((e) => e.event);
    expect(names).toContain('worker_death_unverified');
    expect(names).not.toContain('worker_terminated');
  });

  test('a settled reading costs exactly one call — the retry is not a fixed poll', async () => {
    // Guards against a "fix" that always burns the bound: an immediately-dead process must be
    // read once. Without this, a loop that polled to the deadline regardless would pass every
    // arm above while adding latency to every failed start.
    const { readings } = await runKillPath({ unanswerableReadings: 0, thenValue: 'dead' });
    expect(readings).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* 4.10 / 4.11.6 - CPU fallback after device loss, by mechanism               */
/* ------------------------------------------------------------------------- */

/**
 * The user's ruling is "one GPU retry, then CPU". Through Rev 44 the retry happened and the
 * CPU half did not: a blocked posture plus a GPU request was REFUSED at the start gate, and
 * the supervisor stayed `draining` with no worker - embedding unavailable until an explicit
 * reset unless a caller separately selected CPU.
 *
 * These arms drive the decision directly. That is the point of extracting it: while it lived
 * as locals inside `runSupervisor`, the branch that matters most - authorized GPU under a
 * blocked posture - could only be reached by spawning a real supervisor, and was asserted
 * nowhere.
 */
describe('CP-063 4.10 - a blocked posture falls back to CPU rather than refusing', () => {
  test('blocked + GPU requested starts the CPU binding, and reports the fallback', () => {
    const r = resolveStartBinding('webgpu', 'blocked', undefined);
    expect(r.provider).toBe('cpu');
    // The flag is what `runSupervisor` turns into the content-free `gpu_fallback_cpu`
    // diagnostic. Without it the fallback would be silent, and an operator reading the record
    // could not tell a CPU start that was ASKED for from one that was fallen back to.
    expect(r.fellBackToCpu).toBe(true);
  });

  test('blocked + userAuthorizedGpu keeps GPU - 4.11.6 explicit user action still overrides', () => {
    const r = resolveStartBinding('webgpu', 'blocked', true);
    expect(r.provider).toBe('webgpu');
    expect(r.fellBackToCpu).toBe(false);
    // **This pair is the discriminator, and it is the one the elector arm could not supply.**
    // Since the GPU refusal was retired, an authorized and an unauthorized request under a
    // blocked posture BOTH elect and BOTH spawn - so no election-level outcome separates them.
    // Authorization no longer decides whether a supervisor starts; it decides which binding it
    // runs, and that is only visible here.
    expect(resolveStartBinding('webgpu', 'blocked', undefined).provider).not.toBe(r.provider);
  });

  test('CONTROL: blocked + CPU requested is unchanged, and is not reported as a fallback', () => {
    const r = resolveStartBinding('cpu', 'blocked', undefined);
    expect(r.provider).toBe('cpu');
    // Same provider as the fallback arm, DIFFERENT flag. A CPU start that was asked for is not
    // a fallback, and collapsing the two would make the diagnostic fire on every ordinary
    // start under a blocked posture.
    expect(r.fellBackToCpu).toBe(false);
  });

  test('CONTROL: an ALLOWED posture leaves a GPU request alone', () => {
    const r = resolveStartBinding('webgpu', 'allowed', undefined);
    expect(r.provider).toBe('webgpu');
    expect(r.fellBackToCpu).toBe(false);
  });

  test('MUTATION GUARD: restoring the refusal is not expressible as a passing binding', () => {
    // The mutation this file must catch is "refuse instead of falling back". A refusal has no
    // binding at all, so the observable it would change is the FIRST arm above: `provider`
    // would not be `cpu`, because no worker would start. Recorded here rather than left
    // implicit so the mutation target is named where the arms are.
    //
    // The four combinations are exhaustive over (requested x posture x authorized) that can
    // reach this decision, and exactly one of them falls back.
    const combos = [
      resolveStartBinding('webgpu', 'blocked', undefined),
      resolveStartBinding('webgpu', 'blocked', true),
      resolveStartBinding('cpu', 'blocked', undefined),
      resolveStartBinding('webgpu', 'allowed', undefined),
    ];
    expect(combos.filter((c) => c.fellBackToCpu).length).toBe(1);
    expect(combos.every((c) => c.provider === 'cpu' || c.provider === 'webgpu')).toBe(true);
  });
});
