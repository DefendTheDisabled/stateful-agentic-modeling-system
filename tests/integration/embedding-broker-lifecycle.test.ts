/**
 * Tests — CP-063 §9.1 items 14 (cross-generation bound), 18 (suspend clock), and item 8's
 * DD-10 arm (no replacement when death cannot be verified).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 *
 * ## SCOPE — this file is deliberately PARTIAL, and says so rather than implying coverage
 *
 * §7.2a assigns this path items **5 (terminal-guard exit arm), 8, 13, 14, 15, 18**. This pass
 * lands the arms that are decidable **in process**, against the real modules with injected
 * platform primitives:
 *
 * - **item 14** — the cross-generation failure bound across supervisors, with the clean-exit
 *   cycle §4.11.5 names as the control that a crash-only test would pass while the defect
 *   remained;
 * - **item 18** — outstanding work expiring across a simulated suspend;
 * - **item 8, DD-10 half** — no successor elected when descendant death was not verified;
 * - **item 8, §4.9 idle DECISION RULE** (Rev 38) — `waitForIdle`'s request-based test, driven
 *   directly against an {@link IdleObservable} because the rule is decidable without an OS.
 *   **What this covers and what it does not:** it proves the rule — both conjuncts, their
 *   interaction, the stop signal, and (via a throwing stub) that connection state is not
 *   consulted at all. It does **not** prove the two *inputs* are maintained correctly: that
 *   `lastAcceptedMs` advances exactly at `queue.admit` and that `parentTexts` tracks
 *   outstanding parents is asserted at the source, not yet driven through a real request.
 *   Reading this as closing item 8's idle-exit clause would be the composite-from-parts
 *   overclaim §4.2a records Revs 26/27 making.
 *
 * **What is NOT here, and must not be read as covered.** Every arm requiring *real process
 * trees or a real OS lock primitive*: item 13's crash-while-holding-the-lock arm (which A0
 * showed is the ONLY discriminating one, because a named mutex, `LockFileEx` and an `O_EXCL`
 * file all elect exactly one winner), item 12's platform half, item 15's wedged-worker
 * termination, item 16's real-supervisor-start arm, item 8's spawn/idle-exit/hung-kill/
 * no-orphan arms, and item 5's terminal-guard exit. Those need two real processes and the
 * real `CustodyBackend`; the injected lock and injected spawn used here prove the
 * **orchestration**, never the **primitive** — exactly the distinction `election.ts`'s own
 * header draws, and the composite-from-parts overclaim §4.2a records Revs 26/27 making.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-lifecycle.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// `writeFileSync`, NEVER `Bun.write` — the latter is async, and an un-awaited write races
// the code under test. It cost a false pass here: an un-awaited corrupt-record write left the
// file EMPTY, and the arm still went green because empty is also malformed. It was proving
// malformed-because-empty while claiming malformed-because-corrupt.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  elect,
  type ElectionDependencies,
  type ElectionLock,
  type ElectionOutcome,
  type LockHandle,
} from '../../src/embedding/broker/election.js';
import {
  GENERATIONS_FILE,
  SUPERVISOR_EXIT_FILE,
  type FailureBoundConfig,
  type GenerationsRecord,
  readGenerations,
  writeSupervisorExit,
} from '../../src/embedding/broker/failure-record.js';
import { BrokerQueue } from '../../src/embedding/broker/queue.js';
import { waitForIdle, type IdleObservable } from '../../src/embedding/broker/supervisor.js';
import { deadLiveness } from '../fixtures/broker-liveness-fixtures.js';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-lifecycle-')); });
afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

/* ------------------------------------------------------------------------- */
/* An injected lock that records its own discipline                           */
/* ------------------------------------------------------------------------- */

/**
 * A counting stand-in for §4.11.3's OS primitive.
 *
 * **It proves ordering, never lifetime.** §4.11.3's decisive property — that the lock's
 * lifetime is bound to its holder, so a crash does not brick election — is a property of the
 * *primitive*, and A0 measured that an exclusivity test cannot see it: a named mutex,
 * `LockFileEx` and an `O_EXCL` file all elected exactly one winner, and only the `O_EXCL`
 * bricked. §9.1 item 13's crash arm with two real processes is what discriminates, and it is
 * not in this file.
 *
 * What this DOES prove is that `elect` takes and releases exactly one lease per episode, and
 * that a caller-supplied lease is neither re-acquired nor released — the §18.3 composition
 * gap, which no functional test would otherwise catch.
 */
class CountingLock implements ElectionLock {
  acquired = 0;
  released = 0;
  held = false;
  /**
   * What the seam was asked to lock — **runtime directories**, not names, since pass 9.
   *
   * Renamed from `names` deliberately rather than left alone. The signature is
   * `(string, number)` either side of that change, so `tsc` is completely blind to it: every
   * stub and every call site still compiles while meaning something different. Renaming the
   * recorded field is the one move that converts the change back into a compile error at each
   * assertion that consumed the old meaning.
   */
  readonly runtimeDirectories: string[] = [];
  /** When true, `tryAcquire` reports a lost race. */
  refuse = false;

  async tryAcquire(runtimeDirectory: string, _timeoutMs: number): Promise<LockHandle | null> {
    if (this.refuse) return null;
    if (this.held) {
      // A real primitive would block or time out. Reaching here means `elect` tried to take a
      // lock it already holds, which is precisely the §18.3 defect: on Windows a named mutex
      // is re-entrant for its owning thread and would SILENTLY SUCCEED, leaving the release
      // count one short and dropping the lock mid-repair.
      throw new Error('re-acquired a lock already held — §4.11.3/§4.11.5 composition defect');
    }
    this.held = true;
    this.acquired += 1;
    this.runtimeDirectories.push(runtimeDirectory);
    return {
      release: async () => { this.held = false; this.released += 1; },
    };
  }
}

const BOUND: FailureBoundConfig = { threshold: 3, windowMs: 600_000, cooldownMs: 300_000 };

interface Harness {
  readonly dir: string;
  readonly lock: CountingLock;
  readonly spawns: string[];
  readonly deps: ElectionDependencies;
  now: number;
}

function harness(name: string, options: { spawnFails?: boolean } = {}): Harness {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = new CountingLock();
  const spawns: string[] = [];
  const h: Harness = {
    dir,
    lock,
    spawns,
    now: 1_000_000,
    deps: {
      lock,
      spawn: async ({ endpoint }) => {
        if (options.spawnFails === true) throw new Error('spawn refused by harness');
        spawns.push(endpoint);
      },
      failureBound: BOUND,
      nowMs: () => h.now,
      // **The cross-generation arms elect repeatedly on ONE `R`, and they still issue every
      // time — because `spawn` above is a stub and no supervisor process ever exists.** That
      // is the honest verdict, not a convenience: §4.11.5's re-probe asks whether the
      // RECORDED supervisor is alive, and here there has never been one. Were these spawns
      // real, the second election would now correctly return `lost_race`, which is exactly
      // the property `embedding-broker-end-to-end.test.ts` drives against real processes.
      liveness: deadLiveness('lifecycle: spawn is a stub; no supervisor process exists'),
    },
  };
  return h;
}

async function electOnce(h: Harness, extra: Partial<Parameters<typeof elect>[0]> = {}): Promise<ElectionOutcome> {
  return elect(
    { runtimeDirectory: h.dir, executionProvider: 'cpu', lockWaitMs: 50, ...extra },
    h.deps,
  );
}

function generations(dir: string): GenerationsRecord {
  const read = readGenerations(dir);
  if (read.status !== 'ok') throw new Error(`generations unreadable: ${read.status}`);
  return read.record;
}

/* ========================================================================= */
/* Item 14 — the cross-generation failure bound                              */
/* ========================================================================= */

describe('CP-063 §9.1 item 14 — the bound survives supervisor exit', () => {
  test('a clean IDLE exit does not increment failureCount', async () => {
    // §4.11.5: *"`idle` (§4.9 — normal, and **does not** increment the failure count)"*.
    // This is the arm §9.1 item 14 calls mandatory — *"The negative control must include a
    // clean-exit cycle, not only crash cycles — a test exercising only unclean exits passes
    // while the clean-teardown reset defect remains."*
    const h = harness('bound-idle');

    for (let cycle = 0; cycle < 5; cycle += 1) {
      const outcome = await electOnce(h);
      expect(outcome.status).toBe('elected');
      // The supervisor this generation started exits cleanly on its idle timer (§4.9).
      writeSupervisorExit(h.dir, 'idle');
      h.now += 10_000;
    }

    const record = generations(h.dir);
    expect(record.generationsOpened).toBe(5);
    // The whole point: five full generations, zero failures.
    expect(record.failureCount).toBe(0);
    expect(h.spawns).toHaveLength(5);
    // Election never blocked, so a healthy idle cycle is not rate-limited.
    expect(h.lock.acquired).toBe(5);
    expect(h.lock.released).toBe(5);
  });

  test('an UNCLEAN death increments, and the loop is BOUNDED across supervisors', async () => {
    // The write-ahead detector: `generationsOpened` ahead of closes with no valid exit marker
    // means the prior generation died uncleanly. No timer is trusted and no external observer
    // is required (§4.11.5).
    const h = harness('bound-unclean');

    const outcomes: string[] = [];
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const outcome = await electOnce(h);
      outcomes.push(outcome.status);
      // No `supervisor-exit` marker is written: the supervisor died without one.
      h.now += 10_000;
    }

    // Three elections, then the bound stops the loop — this is the property §4.11.5 exists
    // for: *"a crash → exit → restart loop invisible to each individual supervisor."*
    expect(outcomes.slice(0, 3)).toEqual(['elected', 'elected', 'elected']);
    expect(new Set(outcomes.slice(3))).toEqual(new Set(['blocked']));
    // And no supervisor was started after the bound engaged.
    expect(h.spawns).toHaveLength(3);
  });

  test('NEGATIVE CONTROL — an unbounded loop is detectable by this same harness', async () => {
    // §9.1 item 14: *"with a negative control showing an unbounded loop is detectable."*
    // Without this the arm above could pass on a harness that simply stops electing.
    //
    // The control writes a clean `idle` marker every cycle, so nothing is ever counted as a
    // failure and the loop runs forever. If the bound were broken in the *permissive*
    // direction, the arm above would look exactly like this one — which is what makes the
    // comparison evidence rather than assertion.
    const h = harness('bound-unbounded');

    const outcomes: string[] = [];
    for (let cycle = 0; cycle < 12; cycle += 1) {
      outcomes.push((await electOnce(h)).status);
      writeSupervisorExit(h.dir, 'idle');
      h.now += 10_000;
    }

    expect(outcomes.every((s) => s === 'elected')).toBe(true);
    expect(h.spawns).toHaveLength(12);
    expect(generations(h.dir).failureCount).toBe(0);
  });

  test('an ABSENT or TRUNCATED exit record is unclean, never `idle`', async () => {
    // §4.11.5: *"A missing, malformed, truncated, or partially written record is not `idle` —
    // it is treated as unclean failure. **Fail closed; never parse optimistically.**"*
    // Rev 28 singles this out as *"the one an optimistic parser would silently invert."*
    const h = harness('bound-truncated');

    expect((await electOnce(h)).status).toBe('elected');
    // A partially written marker: the file exists but its content is not a valid record.
    writeFileSync(join(h.dir, SUPERVISOR_EXIT_FILE), '{"schema":"sams.broker.supervi');
    h.now += 10_000;

    expect((await electOnce(h)).status).toBe('elected');
    // Counted as a failure — NOT read as a clean idle exit.
    expect(generations(h.dir).failureCount).toBe(1);

    // Confusable positive control: the SAME position in the cycle with a VALID `idle` marker
    // must not increment. Same code path, one difference — the record's validity.
    const clean = harness('bound-truncated-control');
    expect((await electOnce(clean)).status).toBe('elected');
    writeSupervisorExit(clean.dir, 'idle');
    clean.now += 10_000;
    expect((await electOnce(clean)).status).toBe('elected');
    expect(generations(clean.dir).failureCount).toBe(0);
  });

  test('`failure_bound_reached` bounds election; `gpu_context_lost` schedules a GPU recovery wait, CPU unaffected', async () => {
    // Two distinct exit classes with two distinct consequences (4.11.5, 4.11.6).
    const h = harness('bound-exitclass');
    expect((await electOnce(h)).status).toBe('elected');
    writeSupervisorExit(h.dir, 'failure_bound_reached');
    h.now += 10_000;

    // UNCHANGED. The cross-generation bound still stops election outright; only the GPU half
    // of this arm changed at Stage B.
    const blocked = await electOnce(h);
    expect(blocked.status).toBe('blocked');

    // 4.11.6 - the posture must survive the supervisor that observed the loss. A fresh client,
    // with no memory of that supervisor, still inherits it through the record.
    const g = harness('bound-gpu');
    // CP-stm-106 keys the recovery schedule to this boot. The harness clock starts at
    // 1_000_000 ms, so a boot epoch derived from the host's real uptime is negative on a
    // long-running host (the schedule then reads invalid and nothing waits) and positive
    // within ~16 minutes of boot. Pin the boot so the arm discriminates on every host.
    const electG = (extra: Partial<Parameters<typeof elect>[0]> = {}) => elect(
      { runtimeDirectory: g.dir, executionProvider: 'cpu', lockWaitMs: 50, ...extra },
      { ...g.deps, bootEpochMs: () => 0 });
    expect((await electG()).status).toBe('elected');
    writeSupervisorExit(g.dir, 'gpu_context_lost');
    g.now += 10_000;

    // A CPU successor is unaffected and starts normally; it records the GPU loss once.
    expect((await electG()).status).toBe('elected');

    // CP-stm-106 replaces Rev 45's one-retry-then-CPU rule: GPU loss schedules a timed GPU
    // recovery (30 s first) and never latches CPU. An unauthorized GPU request inside the
    // wait is refused; the user's GPU authorization bypasses it; after the deadline an
    // ordinary GPU request elects again.
    g.now += 10_000;
    expect((await electG({ executionProvider: 'webgpu' })).status).toBe('gpu_blocked');
    g.now += 10_000;
    expect((await electG({ executionProvider: 'webgpu', userAuthorizedGpu: true })).status).toBe('elected');
    g.now += 10_000;
    expect((await electG({ executionProvider: 'webgpu' })).status).toBe('elected');
  });

  test('a corrupt `generations` record fails closed — it is never replaced with a fresh one', async () => {
    // Replacing it would erase an accumulated failure count and turn the bound into a
    // self-clearing one, which is the loop it exists to stop arriving by another route.
    const h = harness('bound-corrupt');
    expect((await electOnce(h)).status).toBe('elected');
    writeFileSync(join(h.dir, GENERATIONS_FILE), 'not json at all');
    h.now += 10_000;

    const outcome = await electOnce(h);
    expect(outcome.status).toBe('records_unusable');
    // Nothing was spawned and no fresh record was written over the corruption.
    expect(h.spawns).toHaveLength(1);
    expect(readFileSync(join(h.dir, GENERATIONS_FILE), 'utf8')).toBe('not json at all');
  });

  test('a failed spawn still counts — `generationsOpened` is not rolled back', async () => {
    // §4.11.5's write-ahead: *"A supervisor that could not start IS a failure, and the next
    // election must count it. Rolling back would hide a reproducible startup failure from the
    // very bound designed to stop it looping."*
    const h = harness('bound-spawnfail', { spawnFails: true });
    const outcome = await electOnce(h);
    expect(outcome.status).toBe('spawn_failed');
    expect(generations(h.dir).generationsOpened).toBe(1);
    // The lock was still released despite the failure — a lock held past a throw is the
    // bricking failure §4.11.3 forbids, arriving by a different route.
    expect(h.lock.acquired).toBe(1);
    expect(h.lock.released).toBe(1);
    expect(h.lock.held).toBe(false);
  });
});

/* ========================================================================= */
/* The §18.3 lock-composition contract                                       */
/* ========================================================================= */

describe('CP-063 §4.11.3/§4.11.5 — one acquisition per episode', () => {
  test('a caller-supplied lease is neither re-acquired nor released', async () => {
    // Evidence §18.3. §4.11.3 step 4 has the monitor elect a successor while already holding
    // the lock, and §4.11.5's issuance order *begins* by acquiring it. On a byte-range lock
    // the naive composition deadlocks; **on a named mutex it silently succeeds**, because A0
    // measured re-entrancy for the owning thread — so the release count runs one short and
    // the lock is dropped mid-repair, while looking like working code.
    const h = harness('lease-carried');
    const lease = await h.lock.tryAcquire(h.dir, 50);
    expect(lease).not.toBeNull();
    expect(h.lock.acquired).toBe(1);

    const outcome = await electOnce(h, { heldLock: lease! });
    expect(outcome.status).toBe('elected');

    // `elect` acquired nothing more…
    expect(h.lock.acquired).toBe(1);
    // …and released nothing: the lease still belongs to its holder for the whole repair.
    expect(h.lock.released).toBe(0);
    expect(h.lock.held).toBe(true);

    await lease!.release();
    expect(h.lock.released).toBe(1);
  });

  test('the ordinary path DOES acquire and release exactly once', async () => {
    // The confusable positive: without it, the arm above would pass on an `elect` that never
    // touched the lock at all.
    const h = harness('lease-ordinary');
    expect((await electOnce(h)).status).toBe('elected');
    expect(h.lock.acquired).toBe(1);
    expect(h.lock.released).toBe(1);
    expect(h.lock.held).toBe(false);
    expect(h.lock.runtimeDirectories).toEqual([h.dir]);
  });

  test('a lost race spawns nothing and issues no generation', async () => {
    const h = harness('lease-lost');
    h.lock.refuse = true;
    expect((await electOnce(h)).status).toBe('lost_race');
    expect(h.spawns).toEqual([]);
    // No records were written, so a losing client cannot rotate a live generation's pair.
    expect(existsSync(join(h.dir, GENERATIONS_FILE))).toBe(false);
  });
});

/* ========================================================================= */
/* Item 18 — outstanding work expires across a suspend                       */
/* ========================================================================= */

describe('CP-063 §9.1 item 18 — the suspend clock', () => {
  const config = {
    globalCap: 16,
    foregroundReservation: 4,
    perConnectionCap: 8,
    foregroundRunBeforeBackground: 8,
    chunkItemsFor: () => 32,
  };

  test('work outstanding across a multi-hour jump expires BEFORE any dispatch', async () => {
    // §4.7: *"An outstanding request across a suspend expires **on a wall-clock or
    // suspend-inclusive clock**… Linux's `CLOCK_MONOTONIC` excludes suspend time, so a
    // request issued before a multi-hour suspend would appear to have aged only milliseconds
    // and would be dispatched to a worker whose caller left long ago."*
    //
    // Rev 22's suspend-inclusive requirement was deleted **on the basis of the claim that
    // expiry handles suspend**, so that claim has to be true for the deletion to hold. This
    // is that proof obligation.
    const queue = new BrokerQueue(config);
    const t0 = 1_000_000;

    const admitted = queue.admit({
      parentId: 'p1',
      connectionId: 'c1',
      serviceClass: 'foreground',
      itemCount: 4,
      expiresAt: t0 + 2_000, // §4.7's scalar-document budget
      computeBudgetMs: 2_000,
    });
    expect(admitted.admitted).toBe(true);
    expect(queue.outstandingTotal()).toBe(1);

    // The machine suspends for three hours and resumes.
    const afterSuspend = t0 + 3 * 60 * 60 * 1000;
    const selection = queue.selectNext(afterSuspend);

    // Dropped **before** a dispatch was produced, never after (§5, §4.5).
    expect(selection.dispatch).toBeNull();
    expect(selection.expired.map((e) => [e.parentId, e.reason])).toEqual([['p1', 'timeout']]);

    // ACCOUNTING, and this is the queue's documented contract rather than an oversight. A
    // settled parent stays counted until the supervisor `release`s it: `outstandingTotal()`
    // is *"admitted and not yet released"*, because §5 defines outstanding as lasting until
    // the response is written. The two populations are deliberate — the global depth cap
    // counts parents still holding text, the per-connection cap counts everything not yet
    // released. An earlier version of this arm asserted 0 here and failed, having encoded
    // the wrong model.
    expect(queue.outstandingTotal()).toBe(1);
    expect(queue.release('p1')).toBe(true);
    expect(queue.outstandingTotal()).toBe(0);
  });

  test('POSITIVE CONTROL — the same request inside its budget IS dispatched', async () => {
    // Without this, the arm above would pass on a queue that expired everything, or on one
    // that never dispatched at all.
    const queue = new BrokerQueue(config);
    const t0 = 1_000_000;

    queue.admit({
      parentId: 'p1',
      connectionId: 'c1',
      serviceClass: 'foreground',
      itemCount: 4,
      expiresAt: t0 + 2_000,
      computeBudgetMs: 2_000,
    });

    const selection = queue.selectNext(t0 + 1_000);
    expect(selection.expired).toEqual([]);
    expect(selection.dispatch).not.toBeNull();
    expect(selection.dispatch!.parentId).toBe('p1');
  });

  test('a jump one millisecond past the deadline expires — the boundary is exact', async () => {
    // The boundary matters: §4.5 derives `expiresAt = receivedAt + remainingBudgetMs` on the
    // supervisor's own clock, and an off-by-one here would either drop live work or dispatch
    // dead work.
    //
    // **The edge is INCLUSIVE — `nowMs >= expiresAt` expires — and that is a deliberate
    // choice the implementation states at `queue.ts:528`:** *"At exactly `expiresAt` the
    // caller's transmitted budget is precisely exhausted, so dispatching there"* buys the
    // caller nothing. §4.5's own wording is *"past its local `expiresAt`"*, which reads
    // exclusive; the two are reconcilable but not identical, and an implementer working from
    // the CP alone could pick either. Queued for the CP rather than asserted silently.
    const t0 = 1_000_000;

    const beforeDeadline = new BrokerQueue(config);
    beforeDeadline.admit({
      parentId: 'p', connectionId: 'c', serviceClass: 'background', itemCount: 1, expiresAt: t0 + 100, computeBudgetMs: 100,
    });
    expect(beforeDeadline.selectNext(t0 + 99).dispatch).not.toBeNull();

    const atDeadline = new BrokerQueue(config);
    atDeadline.admit({
      parentId: 'p', connectionId: 'c', serviceClass: 'background', itemCount: 1, expiresAt: t0 + 100, computeBudgetMs: 100,
    });
    const at = atDeadline.selectNext(t0 + 100);
    expect(at.dispatch).toBeNull();
    expect(at.expired.map((e) => e.reason)).toEqual(['timeout']);

    const pastDeadline = new BrokerQueue(config);
    pastDeadline.admit({
      parentId: 'p', connectionId: 'c', serviceClass: 'background', itemCount: 1, expiresAt: t0 + 100, computeBudgetMs: 100,
    });
    const past = pastDeadline.selectNext(t0 + 101);
    expect(past.dispatch).toBeNull();
    expect(past.expired.map((e) => e.reason)).toEqual(['timeout']);
  });

  test('a suspend expires EVERY outstanding parent, not merely the head', async () => {
    // A queue that expired only the entry it happened to select would leave the rest to be
    // dispatched to a worker whose callers all left — the failure §4.7 describes, surviving
    // in the tail.
    const queue = new BrokerQueue(config);
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i += 1) {
      queue.admit({
        parentId: `p${i}`,
        connectionId: 'c1',
        serviceClass: i % 2 === 0 ? 'foreground' : 'background',
        itemCount: 2,
        expiresAt: t0 + 2_000,
        computeBudgetMs: 2_000,
      });
    }
    expect(queue.outstandingTotal()).toBe(5);

    const selection = queue.selectNext(t0 + 3 * 60 * 60 * 1000);
    expect(selection.dispatch).toBeNull();
    expect(selection.expired).toHaveLength(5);
    expect(new Set(selection.expired.map((e) => e.reason))).toEqual(new Set(['timeout']));

    // Every parent is settled in ONE selection pass — a queue that expired only the entry it
    // happened to pick would leave the tail dispatchable. Accounting follows the release
    // contract: settled-but-unreleased still counts, and only `release` clears it.
    expect(queue.outstandingTotal()).toBe(5);
    for (const settled of selection.expired) expect(queue.release(settled.parentId)).toBe(true);
    expect(queue.outstandingTotal()).toBe(0);
  });
});

/* ========================================================================= */
/* Item 8 — DD-10: no replacement when death cannot be verified              */
/* ========================================================================= */

/**
 * **Titled for what these arms establish, not for the item they sit under.**
 *
 * An earlier revision called this block *"no successor on unverifiable death (DD-10)"*. Its
 * arms do not establish that: DD-10's unverifiable-death case is `monitor.ts`'s repair path,
 * and it is covered in `embedding-broker-account-boundary.test.ts` (*"Death unverified →
 * `repair_incomplete`; no successor started"*, evidence §18.4). What these arms establish is
 * narrower and worth stating exactly — one election issues one supervisor, and every
 * generation rotates both secrets.
 *
 * A block title that claims more than its arms prove is how a reconciliation table acquires a
 * false PASS, since the table is read against test names.
 */
describe('CP-063 §9.1 item 8 — one supervisor per election, and per-generation rotation', () => {
  test('the election path itself starts exactly one supervisor per episode', async () => {
    // The half of item 8 that is decidable here: one election, one spawn. The *concurrent*
    // race and the crash-while-holding arm need two real processes (§9.1 item 13) and are
    // not claimed by this file.
    const h = harness('one-per-episode');
    expect((await electOnce(h)).status).toBe('elected');
    expect(h.spawns).toHaveLength(1);

    // A second election in the same episode issues a NEW generation with a fresh endpoint —
    // never a duplicate of the live one.
    writeSupervisorExit(h.dir, 'idle');
    h.now += 10_000;
    expect((await electOnce(h)).status).toBe('elected');
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[0]).not.toBe(h.spawns[1]);
  });

  test('every generation rotates BOTH `T` and the endpoint name (§4.9)', async () => {
    // §4.9: *"Every supervisor election rotates `T` and the randomized endpoint name."* A
    // generation reusing either would let a client holding a stale pair reach a new
    // supervisor, which §4.4's possession proof is what prevents.
    const h = harness('rotation');
    const tokens: string[] = [];
    const endpoints: string[] = [];

    for (let i = 0; i < 3; i += 1) {
      const outcome = await electOnce(h);
      expect(outcome.status).toBe('elected');
      if (outcome.status === 'elected') endpoints.push(outcome.endpoint);
      tokens.push(readFileSync(join(h.dir, 'token'), 'utf8'));
      writeSupervisorExit(h.dir, 'idle');
      h.now += 10_000;
    }

    expect(new Set(endpoints).size).toBe(3);
    expect(new Set(tokens).size).toBe(3);
  });
});

/* ------------------------------------------------------------------------- */
/* §4.9 idle shutdown — REQUEST-based (Rev 38)                                */
/* ------------------------------------------------------------------------- */

/** Let the poll loop iterate in real time; the decision clock is virtual and separate. */
const tick = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * An {@link IdleObservable} that provides EXACTLY the two facts and throws on anything else.
 *
 * This is the arm for *"regardless of open connections"*. §4.9's decision was changed from
 * connection-count sampling to request-based, and the strongest available statement of that
 * is not an assertion about a count \u2014 it is that the function cannot reach a count at all.
 * A plain object literal would leave a re-added `admittedConnectionCount()` read failing only
 * where some other arm happened to notice; this makes the read itself the failure.
 */
const strictObservable = (
  outstanding: () => number,
  accepted: () => number,
): IdleObservable => new Proxy({} as IdleObservable, {
  get(_target, property): unknown {
    if (property === 'outstandingParentCount') return outstanding;
    if (property === 'lastAcceptedAtMs') return accepted;
    throw new Error(`waitForIdle read an unexpected property: ${String(property)}`);
  },
});

describe('§4.9 idle is request-based (item 8, Rev 38)', () => {
  const WINDOW = 500;

  /**
   * **`waitForIdle` unrefs its poll timer, so a caller driving it in isolation must hold the
   * event loop open itself.** Measured the hard way: without this the first arm hung
   * indefinitely rather than failing, because once `tick()` resolved the unref'd poll timer
   * was the only thing scheduled and Bun's loop had no reason to stay alive.
   *
   * The unref is **correct in production** and is not changed here — §4.9's endpoint is what
   * holds the supervisor's loop open, and the comment at the unref says exactly why a
   * supervisor whose endpoint has already closed must not be kept alive by its own poll. What
   * the hang exposes is a real property of the seam: this function is only drivable in
   * isolation by a caller that supplies the liveness the endpoint normally supplies.
   */
  let keepalive: ReturnType<typeof setInterval> | null = null;
  beforeAll(() => { keepalive = setInterval(() => { /* hold the loop */ }, 5); });
  afterAll(() => { if (keepalive !== null) clearInterval(keepalive); });

  test('exits once the window passes with nothing outstanding and nothing accepted', async () => {
    let clock = 1_000_000;
    const accepted = clock;
    let done = false;

    const waiting = waitForIdle(strictObservable(() => 0, () => accepted), {
      idleShutdownMs: WINDOW,
      idlePollMs: 2,
      nowMs: () => clock,
    }).then(() => { done = true; });

    await tick(20);
    expect(done).toBe(false);          // the window has not passed on the VIRTUAL clock

    clock += WINDOW + 1;
    await waiting;
    expect(done).toBe(true);
  });

  test('does NOT exit while a parent is outstanding, however long past the window', async () => {
    // The mid-dispatch guard. A custody window is `SUPERVISOR_CUSTODY_DEADLINE_MS` — far
    // longer than any plausible idle window — so a time-only rule would abandon a long batch
    // the client still awaits. **Named, not numbered**: that constant is derived from
    // `batchTimeoutMs`, so B5's measurement moved it and a restated figure would have been
    // stranded here without failing anything (F-2).
    let clock = 1_000_000;
    const accepted = clock;
    let outstanding = 1;
    let done = false;

    const waiting = waitForIdle(strictObservable(() => outstanding, () => accepted), {
      idleShutdownMs: WINDOW,
      idlePollMs: 2,
      nowMs: () => clock,
    }).then(() => { done = true; });

    clock += WINDOW * 100;             // wildly past the window
    await tick(30);
    expect(done).toBe(false);

    // …and the CONFUSABLE POSITIVE: the only thing holding it was the outstanding parent, so
    // releasing that must release the wait. Without this half, a `waitForIdle` that never
    // returned at all would pass the assertion above.
    outstanding = 0;
    await waiting;
    expect(done).toBe(true);
  });

  test('does NOT exit while dispatches keep being accepted, with nothing outstanding', async () => {
    // The request-based property itself: zero outstanding is NOT idle if work keeps arriving.
    // Under the old connection-count rule this supervisor would also have stayed alive, but
    // only incidentally — because a connection was open. Here nothing is open at all.
    let clock = 1_000_000;
    let accepted = clock;
    let done = false;

    const waiting = waitForIdle(strictObservable(() => 0, () => accepted), {
      idleShutdownMs: WINDOW,
      idlePollMs: 2,
      nowMs: () => clock,
    }).then(() => { done = true; });

    for (let i = 0; i < 5; i += 1) {
      clock += WINDOW - 1;
      accepted = clock;                // a dispatch accepted just before the window elapsed
      await tick(10);
      expect(done).toBe(false);
    }

    clock += WINDOW + 1;               // now let it go quiet
    await waiting;
    expect(done).toBe(true);
  });

  test('stopSignal abandons the loop before the window elapses', async () => {
    let clock = 1_000_000;
    let resolveStop: () => void = () => {};
    const stopSignal = new Promise<void>((resolve) => { resolveStop = resolve; });
    let done = false;

    const waiting = waitForIdle(strictObservable(() => 3, () => clock), {
      idleShutdownMs: WINDOW,
      idlePollMs: 2,
      nowMs: () => clock,
      stopSignal,
    }).then(() => { done = true; });

    await tick(20);
    expect(done).toBe(false);          // three parents outstanding: nothing else would release it

    resolveStop();
    await waiting;
    expect(done).toBe(true);
  });

  test('CALIBRATION — the strict observable really does reject any other property', () => {
    // If this throws nothing, every arm above is asserting over an ordinary object and the
    // "cannot reach a connection count" claim is vacuous.
    const observable = strictObservable(() => 0, () => 0);
    expect(() => (observable as unknown as { admittedConnectionCount: () => number })
      .admittedConnectionCount()).toThrow('unexpected property');
    // …and the two legitimate reads must NOT throw, or the arms above would pass for the
    // wrong reason (a rejection that fires on everything proves nothing about the two).
    expect(observable.outstandingParentCount()).toBe(0);
    expect(observable.lastAcceptedAtMs()).toBe(0);
  });
});
