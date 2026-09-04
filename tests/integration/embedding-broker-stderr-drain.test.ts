/**
 * CP-063 Stage B — freeze row 18: the host drains, discards, and counts worker stderr.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B freeze row 18).
 * Frozen by: §6 freeze row 18, §7.2b (`worker-host.ts`, `constants.ts` rows; the
 * `embedding-broker-*` test pattern), §13.5.1 (content-free diagnostics), §4.8a.
 *
 * ## What B4 left, and what measurement changed about it
 *
 * B4 recorded the gap precisely: *"`worker-host.ts` pipes the worker's stderr and **never
 * reads it** — the drain/discard/count is not implemented, so nothing is retained by
 * construction, and the burst-deadlock row 18 warns about remains untested."*
 *
 * It is now tested, and **the hazard row 18 names does not exist on this platform.** An
 * undrained stderr pipe does not block the writer at 8 MiB, 64 MiB or 256 MiB under Bun on
 * Windows: the child completes its writes, reaches stdout, and exits 0 in ~50–420 ms. Writing
 * an arm that asserted a stall would have been an assertion that could never pass, and
 * "fixing" it until it went green would have been worse.
 *
 * What the same measurement found instead is a real defect, with a clean confusable negative.
 * The unread bytes do not evaporate — they accumulate in the **supervisor's** address space at
 * roughly twice the written volume, unbounded, for the life of the generation:
 *
 * | written | parent drains? | stalled? | parent RSS growth |
 * |---|---|---|---|
 * | 64 MiB | no | no | +121 MB |
 * | 64 MiB | yes | no | +25 MB |
 * | 256 MiB | no | no | +557 MB |
 *
 * Same fixture, same bytes, same spawn — only the reader differs. For a supervisor that holds
 * a model and lives for §4.9's idle window, that is a worse failure than a stall, because
 * nothing reports it. **The drain's warrant is that, plus row 18's count; it is not a deadlock
 * remedy, and this file does not claim one.**
 *
 * ## Why there is no "dispatch in flight" arm on the fake rig
 *
 * A fake child's stdout and stderr are independent JavaScript streams, so "the flood did not
 * block the protocol channel" is true there **by construction** — an assertion whose passing
 * is not evidence of the property it names. The question only has content against a real OS
 * pipe, which is what §3's arms use.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { WORKER_STDERR_COUNT_CAP_BYTES } from '../../src/embedding/broker/constants.js';
import {
  BrokerWorkerHost,
  type SpawnedChild,
  type WorkerHostDiagnostic,
} from '../../src/embedding/broker/worker-host.js';
import type { CustodyBackend, ProcessIdentity } from '../../src/embedding/broker/custody-backend.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const BURST_FIXTURE = join(
  PACKAGE_ROOT, 'tests', 'fixtures', 'embedding-broker', 'stderr-burst-fixture.ts');

const MB = 1024 * 1024;
const FAKE_SUPERVISOR_PID = 515_151;

const fakeIdentity = (processId: number): ProcessIdentity =>
  ({ processId, createdAtMs: 1 } as unknown as ProcessIdentity);

async function waitFor(predicate: () => boolean, budgetMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => { setTimeout(r, 5); });
  }
  return predicate();
}

/* ========================================================================= */
/* A controllable child — stderr this test drives chunk by chunk             */
/* ========================================================================= */

class BurstChild {
  readonly written: Uint8Array[] = [];
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  exitCode: number | null = null;

  private outCtl!: ReadableStreamDefaultController<Uint8Array>;
  private errCtl!: ReadableStreamDefaultController<Uint8Array>;
  private exitResolve!: (code: number) => void;

  readonly stdin = {
    write: (chunk: Uint8Array): number => { this.written.push(chunk); return chunk.byteLength; },
    flush: (): number => 0,
    end: (): void => { this.finish(0); },
  };

  constructor(readonly pid: number) {
    this.stdout = new ReadableStream<Uint8Array>({ start: (c) => { this.outCtl = c; } });
    this.stderr = new ReadableStream<Uint8Array>({ start: (c) => { this.errCtl = c; } });
    this.exited = new Promise<number>((resolve) => { this.exitResolve = resolve; });
  }

  emitStderr(bytes: Uint8Array): void { this.errCtl.enqueue(bytes); }

  finish(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    try { this.outCtl.close(); } catch { /* already closed */ }
    try { this.errCtl.close(); } catch { /* already closed */ }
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
  readonly children: BurstChild[];
  readonly events: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
}

const rigs: BrokerWorkerHost[] = [];
const allChildren: BurstChild[] = [];

function makeRig(name: string, spawnReal = false, childEnv: Record<string, string> = {}): Rig {
  const layout = getCurrentIsolationLayout();
  const dir = join(layout.temp, `row18-${name}`);
  const run = join(dir, 'run');
  mkdirSync(run, { recursive: true });
  const entry = spawnReal ? BURST_FIXTURE : join(dir, 'worker.mjs');
  if (!spawnReal) Bun.write(entry, '// never executed by this rig\n');

  const children: BurstChild[] = [];
  const events: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  let nextPid = FAKE_SUPERVISOR_PID + 1;

  const host = new BrokerWorkerHost(
    {
      workerEntry: entry,
      workingDirectory: run,
      cacheRoot: join(dir, 'cache'),
      executionProvider: 'cpu',
      readyDeadlineMs: 4_000,
      nestingFailureKillGraceMs: 250,
    },
    {
      custody: stubCustody(),
      outerTree: null,
      supervisorIdentity: fakeIdentity(FAKE_SUPERVISOR_PID),
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { events.push({ event, detail }); },
      spawn: spawnReal
        ? ({ commandLine, cwd }) => Bun.spawn(commandLine as string[], {
          cwd,
          env: buildCurrentIsolatedChildEnvironment(
            { SAMS_DEBUG: '', ...childEnv }) as Record<string, string>,
          stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        }) as unknown as SpawnedChild
        : () => {
          const child = new BurstChild(nextPid);
          nextPid += 1;
          children.push(child);
          allChildren.push(child);
          return child as unknown as SpawnedChild;
        },
    },
  );

  rigs.push(host);
  return { host, children, events };
}

afterAll(async () => {
  for (const h of rigs) { try { await h.stop(); } catch { /* best effort */ } }
  // **Every fake child's streams must be closed, or this file never exits.**
  //
  // `StderrDrain` holds an outstanding `reader.read()` on each child's stderr. A `BurstChild`
  // whose `finish()` is never called leaves that stream open with a pending read, and the
  // test process cannot drain its event loop — the run hangs *after* the arms have all
  // passed, with no output, because Bun prints a file's results only on completion.
  //
  // The landed `embedding-broker-profile-route` rig does exactly this for the same reason;
  // omitting it here cost a 240 s hang that looked like a source deadlock and was not.
  for (const c of allChildren) { try { c.finish(0); } catch { /* already finished */ } }
});

/* ========================================================================= */
/* 1. Counting, saturation, and what is NOT retained                         */
/* ========================================================================= */

describe('CP-063 freeze row 18 — the drain counts and saturates', () => {
  test('bytes written DURING the custody handshake are counted, and stay exact below the cap', async () => {
    const rig = makeRig('below-cap');
    const started = rig.host.ensureStarted().catch(() => undefined);

    // The fake `spawn` seam runs inside `startGeneration`, so observing a child here places us
    // *before* `generationState` is installed — there are still identity, adoption and
    // membership awaits to go. `stderrCounters()` therefore reads `null` at this instant, and
    // an earlier version of this arm asserted `{bytes: 0}` here and failed for that reason.
    await waitFor(() => rig.children.length > 0);
    const child = rig.children[0]!;
    expect(rig.host.stderrCounters()).toBeNull();

    // Emitted INSIDE that window. This is the arm for the design decision to attach the drain
    // immediately after spawn rather than alongside the generation: a child can write from its
    // first instruction, and every step of the custody handshake is an `await`.
    child.emitStderr(new Uint8Array(1_000));
    child.emitStderr(new Uint8Array(2_345));

    const observable = await waitFor(() => rig.host.stderrCounters() !== null);
    expect(observable).toBe(true);

    // Exact, not approximate: a counter that drifted would still "grow", and an arm asserting
    // only growth would pass on a drain that double-counted or dropped chunks. That these
    // bytes are here at all is the early-attachment claim — a drain created with the
    // generation would have missed every one of them.
    const counted = await waitFor(() => (rig.host.stderrCounters()?.bytes ?? 0) === 3_345);
    expect({ counted, snapshot: rig.host.stderrCounters() })
      .toEqual({ counted: true, snapshot: { bytes: 3_345, overflow: false } });

    // Close this arm's child before returning. `StderrDrain` holds an outstanding
    // `reader.read()` on the child's stderr, and a stream left open outlives the arm — the
    // landed `profile-route` rig avoids this by closing stderr at construction, which is the
    // only structural difference between its fake child and this one.
    child.finish(0);
    await started;
  }, 30_000);

  test('the counter saturates AT the cap and reports overflow, never beyond', async () => {
    const rig = makeRig('saturate');
    void rig.host.ensureStarted().catch(() => { /* not this arm's claim */ });
    await waitFor(() => rig.children.length > 0);
    const child = rig.children[0]!;

    // Well past the cap, in chunks, so saturation is reached mid-stream rather than by one
    // oversized write.
    for (let i = 0; i < 40; i += 1) child.emitStderr(new Uint8Array(64 * 1024));
    const saturated = await waitFor(() => rig.host.stderrCounters()?.overflow === true);

    expect(saturated).toBe(true);
    expect(rig.host.stderrCounters()).toEqual({
      bytes: WORKER_STDERR_COUNT_CAP_BYTES,
      overflow: true,
    });

    // CONFUSABLE NEGATIVE for the cap itself: 2.5 MiB was written, so a counter that simply
    // reported the true total would read 2,621,440 here. Pinning the value proves it pinned.
    expect(rig.host.stderrCounters()?.bytes).toBeLessThan(40 * 64 * 1024);

    child.finish(0);
  }, 30_000);

  test('the exposed surface carries a count and a bit — no bytes, by construction', async () => {
    const rig = makeRig('content-free');
    void rig.host.ensureStarted().catch(() => { /* not this arm's claim */ });
    await waitFor(() => rig.children.length > 0);
    const child = rig.children[0]!;

    // Recognisable content. If any of it were retained anywhere reachable, this is what would
    // show up.
    const needle = 'ROW18-STDERR-NEEDLE-7F31';
    child.emitStderr(new TextEncoder().encode(`${needle} ${needle} ${needle}`));
    await waitFor(() => (rig.host.stderrCounters()?.bytes ?? 0) > 0);

    const snap = rig.host.stderrCounters();
    // The whole exposed shape is two primitives. There is no accessor that could return a
    // chunk, so "retains zero payload bytes" is a property of the type, not a promise.
    expect(Object.keys(snap ?? {}).sort()).toEqual(['bytes', 'overflow']);
    expect(typeof snap?.bytes).toBe('number');
    expect(typeof snap?.overflow).toBe('boolean');
    expect(JSON.stringify(snap)).not.toContain(needle);

    child.finish(0);
    await waitFor(() => rig.events.some((e) => e.event === 'worker_stderr'));
    const emitted = rig.events.filter((e) => e.event === 'worker_stderr');
    expect(emitted).toHaveLength(1);
    // The diagnostic detail is pinned to a shape, so a later edit that appended a sample of
    // the stream would fail here rather than pass as "still content-free enough".
    expect(emitted[0]!.detail).toMatch(/^bytes=\d+ overflow=(?:true|false)$/u);
    expect(JSON.stringify(rig.events)).not.toContain(needle);
  }, 30_000);

  test('`stderrCounters()` is null only when no generation exists', () => {
    const rig = makeRig('no-generation');
    expect(rig.host.stderrCounters()).toBeNull();
  });
});

/* ========================================================================= */
/* 2. A real OS pipe — the production drain against an 8 MiB burst           */
/* ========================================================================= */

describe('CP-063 freeze row 18 — a real 8 MiB stderr burst through the landed drain', () => {
  test('the drain reads a real pipe to saturation and the host does not hang', async () => {
    // Silent on stdout and held open past the 4 s READY deadline — see the fixture header for
    // why a marker here would make the arm measure frame validation instead of the drain.
    const rig = makeRig('real-burst', true, {
      ROW18_TOTAL_BYTES: String(8 * MB),
      ROW18_MARKER: '0',
      ROW18_HOLD_MS: '15000',
    });

    // Settled into a value rather than left floating: the start is *expected* to reject, and
    // an un-awaited rejection surfaces as a test error mid-poll (which is how the first
    // version of this arm failed at 65 ms).
    const started = rig.host.ensureStarted().then(() => null).catch((e: unknown) => e);

    const saturated = await waitFor(() => rig.host.stderrCounters()?.overflow === true, 20_000);
    expect(saturated).toBe(true);
    // 8 MiB crossed a 1 MiB cap: the count must be pinned, not the true total.
    expect(rig.host.stderrCounters()?.bytes).toBe(WORKER_STDERR_COUNT_CAP_BYTES);

    // The host reaches its own deadline rather than wedging. A hang fails this by test
    // timeout, which is the observation the arm exists to make.
    expect(await started).toBeInstanceOf(Error);

    const events = rig.events.map((e) => e.event);
    expect(events).toContain('worker_spawned');
    // The READY deadline expiring on a live child is `worker_start_unwound`; a child that had
    // died first would have gone through `onWorkerGone` instead, and the hold is what keeps
    // those two apart.
    expect(events).toContain('worker_start_unwound');
  }, 60_000);
});

/* ========================================================================= */
/* 3. The defect that actually exists — undrained bytes buffer in the PARENT */
/* ========================================================================= */

/**
 * Spawn the burst fixture directly and measure this process while it runs.
 *
 * Direct rather than through the host, because the claim is about the difference a reader
 * makes to the *parent's* memory, and the host would add its own allocations to both arms.
 */
async function measureBurst(totalBytes: number, drainStderr: boolean): Promise<{
  markerSeen: boolean; rssGrowthMB: number; stderrBytes: number; elapsedMs: number;
}> {
  Bun.gc(true);
  await new Promise((r) => { setTimeout(r, 150); });
  const rss0 = process.memoryUsage.rss();
  const t0 = Date.now();

  const child = Bun.spawn([process.execPath, BURST_FIXTURE, String(totalBytes)], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }) as Record<string, string>,
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });

  let stderrBytes = 0;
  if (drainStderr) {
    void (async () => {
      const r = child.stderr.getReader();
      try {
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          if (value !== undefined) stderrBytes += value.byteLength;
        }
      } catch { /* closed */ }
    })();
  }

  let markerSeen = false;
  const dec = new TextDecoder();
  let acc = '';
  const reader = child.stdout.getReader();
  const readMarker = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) acc += dec.decode(value, { stream: true });
        if (acc.includes('MARKER:')) { markerSeen = true; break; }
      }
    } catch { /* closed */ }
  })();

  await Promise.race([readMarker, new Promise((r) => { setTimeout(r, 20_000); })]);
  const rssGrowthMB = Math.round((process.memoryUsage.rss() - rss0) / MB);
  const elapsedMs = Date.now() - t0;
  try { child.kill(); } catch { /* gone */ }
  return { markerSeen, rssGrowthMB, stderrBytes, elapsedMs };
}

describe('CP-063 freeze row 18 — what an UNDRAINED pipe actually does here', () => {
  test('FINDING: it does not deadlock — the writer completes and reaches stdout', async () => {
    // Recorded as a measurement, because row 18 asserts the opposite hazard and a burst test
    // that quietly failed to reproduce it would leave the row looking discharged.
    const undrained = await measureBurst(8 * MB, false);
    expect(undrained.markerSeen).toBe(true);
    expect(undrained.elapsedMs).toBeLessThan(20_000);
  }, 60_000);

  test('DEFECT + CONFUSABLE NEGATIVE: the unread bytes accumulate in the parent', async () => {
    // Same fixture, same byte count, same spawn. The only difference between the two arms is
    // whether this process reads the pipe — which is exactly the change the drain makes.
    const undrained = await measureBurst(64 * MB, false);
    const drained = await measureBurst(64 * MB, true);

    // The drained arm is also the instrument's calibration: it proves the fixture really did
    // write 64 MiB, so the undrained arm's growth is buffered stderr rather than noise.
    expect(drained.stderrBytes).toBe(64 * MB);
    expect(undrained.stderrBytes).toBe(0);
    expect(undrained.markerSeen && drained.markerSeen).toBe(true);

    // DEGENERACY GUARD. RSS is a noisy instrument, and an arm that passed because *neither*
    // number moved would establish nothing while looking green. Measured: +121 MB undrained
    // vs +25 MB drained at this volume, so the margin here is wide.
    if (undrained.rssGrowthMB < 10 && drained.rssGrowthMB < 10) {
      throw new Error(
        `RSS instrument did not track either arm (undrained=${undrained.rssGrowthMB} MB, `
        + `drained=${drained.rssGrowthMB} MB); the comparison below would be vacuous`);
    }

    expect({
      undrainedGrewSubstantially: undrained.rssGrowthMB > 40,
      undrainedExceedsDrained: undrained.rssGrowthMB > drained.rssGrowthMB * 2,
    }).toEqual({ undrainedGrewSubstantially: true, undrainedExceedsDrained: true });
  }, 120_000);
});
