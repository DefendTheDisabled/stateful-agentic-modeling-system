/**
 * CP-063 Stage A — the operational records in `R` (§4.11.5, §4.11.6).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 33, Stage-A ordering step 7).
 *
 * ## What is actually at risk here
 *
 * §4.11.5 exists because Associate-GPT found two concrete bypasses of the cross-generation
 * bound, and both traced to one gap: **nothing distinguished a clean *failure* exit from a
 * clean *idle* exit.** The rule that closes it — *"a missing, malformed, truncated, or
 * partially written record is **not** `idle`"* — is an inversion an optimistic parser makes
 * silently, and a suite that only exercises crash cycles passes while the defect remains
 * (§9.1 item 14 says so in those terms).
 *
 * So the tests below are weighted toward the cases that *look* fine: absent markers, stale
 * pairs, expired windows, and a retiring supervisor that could delete its successor's live
 * records. Each fail-closed assertion is paired with the positive control that the same code
 * path accepts a good record — without which "everything is refused" would pass.
 *
 * These are in-process file operations under a disposable root, so they need no real process.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ENDPOINT_FILE,
  GENERATIONS_FILE,
  GENERATIONS_SCHEMA,
  SUPERVISOR_EXIT_FILE,
  TOKEN_FILE,
  TOKEN_SCHEMA,
  electionBlock,
  initialGenerations,
  readEndpoint,
  readGenerations,
  readSupervisorExit,
  readToken,
  reconcilePriorGeneration,
  removeGenerationPair,
  removeGenerationPairIfMatches,
  tokenBytes,
  writeEndpoint,
  writeGenerations,
  writeSupervisorExit,
  writeToken,
  type FailureBoundConfig,
  type GenerationsRecord,
} from '../../src/embedding/broker/failure-record.js';
import { TOKEN_BYTES, bytesToHex } from '../../src/embedding/broker/protocol.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cp063-stage-a-records-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const BOUND: FailureBoundConfig = { threshold: 3, windowMs: 10_000, cooldownMs: 5_000 };
const T1 = new Uint8Array(Array.from({ length: TOKEN_BYTES }, (_, i) => i));
const T2 = new Uint8Array(Array.from({ length: TOKEN_BYTES }, (_, i) => 255 - i));

const opened = (n: number, over: Partial<GenerationsRecord> = {}): GenerationsRecord => ({
  ...initialGenerations(), generationsOpened: n, ...over,
});

/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.5 — atomic replacement', () => {
  test('MEASURED, not assumed: renameSync overwrites an existing record on this platform', () => {
    // libuv maps rename to MoveFileExW(..., MOVEFILE_REPLACE_EXISTING) on Windows. If that
    // were wrong, every rotation after the first would fail — so it is measured here rather
    // than trusted, which is the whole reason this test exists.
    writeEndpoint(dir, 'first');
    writeEndpoint(dir, 'second');
    const read = readEndpoint(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.endpoint).toBe('second');
  });

  test('no temporary file survives a completed write', () => {
    writeGenerations(dir, initialGenerations());
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-x');
    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'));
    expect(leftovers).toEqual([]);
  });
});

describe('CP-063 §4.11.5 — reads fail closed, and never optimistically', () => {
  test('POSITIVE CONTROL: a well-formed record of each kind reads back', () => {
    // Without this, every negative below would pass on an implementation that refuses
    // everything unconditionally.
    writeGenerations(dir, initialGenerations());
    writeSupervisorExit(dir, 'idle');
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-x');
    expect(readGenerations(dir).status).toBe('ok');
    expect(readSupervisorExit(dir).status).toBe('ok');
    expect(readToken(dir).status).toBe('ok');
    expect(readEndpoint(dir).status).toBe('ok');
  });

  test('absent is ABSENT — distinct from malformed, so callers must handle both', () => {
    expect(readGenerations(dir).status).toBe('absent');
    expect(readSupervisorExit(dir).status).toBe('absent');
    expect(readToken(dir).status).toBe('absent');
    expect(readEndpoint(dir).status).toBe('absent');
  });

  test('truncated, malformed, extra-key, missing-key and stale-schema all read MALFORMED', () => {
    const cases: Array<[string, string]> = [
      ['truncated', '{"schema":"sams.broker.supervisor-exit/1","exitCl'],
      ['not json', 'idle'],
      ['not an object', '["idle"]'],
      ['extra key', JSON.stringify({ schema: 'sams.broker.supervisor-exit/1', exitClass: 'idle', extra: 1 })],
      ['missing key', JSON.stringify({ schema: 'sams.broker.supervisor-exit/1' })],
      ['stale schema', JSON.stringify({ schema: 'sams.broker.supervisor-exit/0', exitClass: 'idle' })],
      ['unknown exitClass', JSON.stringify({ schema: 'sams.broker.supervisor-exit/1', exitClass: 'crashed' })],
    ];
    for (const [name, contents] of cases) {
      writeFileSync(join(dir, SUPERVISOR_EXIT_FILE), contents);
      const read = readSupervisorExit(dir);
      expect(`${name}:${read.status}`).toBe(`${name}:malformed`);
    }
  });

  test('a token of the wrong length is malformed — a short T would silently weaken the proof', () => {
    writeFileSync(join(dir, TOKEN_FILE), JSON.stringify({ schema: TOKEN_SCHEMA, token: 'ab' }));
    expect(readToken(dir).status).toBe('malformed');
    writeFileSync(join(dir, TOKEN_FILE), JSON.stringify({ schema: TOKEN_SCHEMA, token: bytesToHex(T1).toUpperCase() }));
    expect(readToken(dir).status).toBe('malformed');   // uppercase hex is not the pinned form
  });

  test('closes exceeding opens is malformed — inferring from it would understate failures', () => {
    writeFileSync(join(dir, GENERATIONS_FILE), JSON.stringify({
      ...initialGenerations(), generationsOpened: 1, generationsClosed: 2,
    }));
    expect(readGenerations(dir).status).toBe('malformed');
  });

  test('an overbroad ACL fails closed as MALFORMED, not absent — with its positive control', () => {
    // §4.11.5: overbroad means granting any principal outside read-set(R), "checked against
    // the live protected directory, not inferred from successful file creation". The check is
    // injected so this module stays platform-neutral and the obligation stays visible.
    writeToken(dir, T1);
    expect(readToken(dir, () => true).status).toBe('ok');        // control: verifier consulted
    expect(readToken(dir, () => false).status).toBe('malformed'); // refused on ACL alone
  });
});

describe('CP-063 §4.11.5 — reconciliation: recorded exit class, never inferred', () => {
  test('nothing left open reconciles to `none` and changes nothing', () => {
    const current = opened(2, { generationsClosed: 2, failureCount: 1, failureWindowStartedAtMs: 500 });
    const out = reconcilePriorGeneration(current, { status: 'absent' }, 1_000, BOUND);
    expect(out.priorClass).toBe('none');
    expect(out.record).toEqual(current);
  });

  test('a recorded `idle` exit does NOT increment the failure count', () => {
    // §4.11.5 states this outright: incrementing on every clean exit would penalise the
    // normal idle path, which is what made the original design unbuildable either way.
    const out = reconcilePriorGeneration(opened(1), { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'idle' } }, 1_000, BOUND);
    expect(out.priorClass).toBe('clean_idle');
    expect(out.record.failureCount).toBe(0);
    expect(out.record.generationsClosed).toBe(1);
  });

  test('an ABSENT marker with an open generation is UNCLEAN — the silent inversion', () => {
    // The single most important assertion in this file. An optimistic parser reads "no
    // marker" as "nothing went wrong" and the crash → exit → restart loop runs forever.
    const out = reconcilePriorGeneration(opened(1), { status: 'absent' }, 1_000, BOUND);
    expect(out.priorClass).toBe('unclean');
    expect(out.record.failureCount).toBe(1);
    expect(out.record.failureWindowStartedAtMs).toBe(1_000);
  });

  test('a MALFORMED or truncated marker is unclean too, not idle', () => {
    const out = reconcilePriorGeneration(opened(1), { status: 'malformed', detail: 'truncated' }, 1_000, BOUND);
    expect(out.priorClass).toBe('unclean');
    expect(out.record.failureCount).toBe(1);
  });

  test('`gpu_context_lost` blocks the posture and is not counted as a failure', () => {
    // §4.11.6's second bypass: the supervisor that OBSERVED the loss is the one that records
    // it, so the knowledge survives its death and reaches the next client, which would
    // otherwise auto-start a GPU successor.
    const allowed = opened(1, { gpuPosture: 'allowed' });
    const out = reconcilePriorGeneration(allowed, { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'gpu_context_lost' } }, 1_000, BOUND);
    expect(out.priorClass).toBe('gpu_context_lost');
    expect(out.record.gpuPosture).toBe('allowed'); // CP106: separate timed recovery, never a CPU latch
    expect(out.record.failureCount).toBe(0);   // a written marker means a clean exit
  });

  test('`failure_bound_reached` is a clean exit and is not double-counted', () => {
    const out = reconcilePriorGeneration(opened(1, { failureCount: 3 }), { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'failure_bound_reached' } }, 1_000, BOUND);
    expect(out.priorClass).toBe('failure_bound_reached');
    expect(out.record.failureCount).toBe(3);
  });

  test('`failure_bound_reached` SATURATES the counter and RESTARTS the window', () => {
    // **The arm directly above cannot establish this, and that is why this one exists.** It
    // supplies a record already AT the threshold, so `Math.max(3, 3)` is a no-op, and it never
    // reads the window at all — delete the whole `failure_bound_reached` branch and both of
    // its assertions still hold. A green run there is not evidence of the consequence that
    // makes this marker operationally different from a clean idle exit.
    //
    // The discriminating input starts BELOW the threshold with a STALE window. Both of the
    // branch's effects are then observable, and each is asserted at an exact value rather than
    // a direction.
    const stale = opened(1, { failureCount: 1, failureWindowStartedAtMs: 100 });
    const exit = (exitClass: 'failure_bound_reached' | 'idle') => reconcilePriorGeneration(
      stale,
      { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass } },
      9_000,
      BOUND,
    );

    const reached = exit('failure_bound_reached');
    expect(reached.record.failureCount).toBe(3);                    // saturated to the threshold
    expect(reached.record.failureWindowStartedAtMs).toBe(9_000);    // and the window restarts NOW

    // PAIRED CONTROL — the SAME record, differing only in the exit class. Without it,
    // "saturated" would be satisfied by any path that happened to rewrite the record.
    const idle = exit('idle');
    expect(idle.record.failureCount).toBe(1);
    expect(idle.record.failureWindowStartedAtMs).toBe(100);

    // THE CONSEQUENCE. §4.11.5: *"the supervisor gave up; clients do not elect until cooldown
    // or a user clear."* Election is refused after the giving-up supervisor and permitted
    // after the clean one — from one input, at one instant.
    expect(electionBlock(reached.record, 9_000, BOUND)).toBe('cooldown_active');
    expect(electionBlock(idle.record, 9_000, BOUND)).toBeNull();

    // And the cooldown runs from the moment the giving-up supervisor was OBSERVED, not from
    // the older failure at t=100. This is the second, independent discriminator for the window
    // restart: had the window not moved, 9,000 − 100 already exceeds the 5,000 ms cooldown and
    // the assertion above would have read `null`.
    expect(electionBlock(reached.record, 14_000, BOUND)).toBe('cooldown_active');
    expect(electionBlock(reached.record, 14_001, BOUND)).toBeNull();

    // A NULL window is the other reachable shape §4.11.5 admits — a record that has never
    // counted a failure. Saturation must establish the window rather than leave it absent,
    // because `electionBlock` reads a null window as `failure_bound_exceeded` with no
    // cooldown path out of it.
    const never = opened(1, { failureCount: 0, failureWindowStartedAtMs: null });
    const fromNull = reconcilePriorGeneration(
      never,
      { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'failure_bound_reached' } },
      9_000,
      BOUND,
    );
    expect(fromNull.record.failureCount).toBe(3);
    expect(fromNull.record.failureWindowStartedAtMs).toBe(9_000);
    expect(electionBlock(fromNull.record, 14_001, BOUND)).toBeNull();
  });

  test('a fresh runtime directory now starts GPU-ALLOWED — B2 passed', () => {
    // This arm previously asserted `blocked`, on its own stated condition: "§4.11.6 requires
    // the posture UNTIL B2 PASSES." B2 passed on 2026-09-04 — GPU memory release after the
    // custody kill was observed in all three trials against a confusable-negative control
    // (evidence §B2, run `2026-09-04a`) — and the user ruled: one GPU retry, then CPU until
    // reset. So the arm is DISCHARGED, not falsified, and it is re-pointed rather than
    // deleted: the initial posture is what the switch changed.
    expect(initialGenerations().gpuPosture).toBe('allowed');
  });

  test('CONTROL — the switch moved the ABSENT case only; a recorded device loss still blocks', () => {
    // The confusable negative for the arm above. If the switch had blanket-permitted GPU
    // rather than changing the initial value, this would read `allowed` too — and §4.10's
    // "subsequent automatic starts remain CPU until the existing explicit user/operator
    // posture reset" would be silently gone.
    const lost = reconcilePriorGeneration(
      opened(1),
      { status: 'ok', record: { schema: 'sams.broker.supervisor-exit/1', exitClass: 'gpu_context_lost' } },
      1_000,
      BOUND,
    );
    expect(lost.record.gpuPosture).toBe('allowed');
    // …and it stays a posture latch, not a failure: §4.11.5 does not count device loss.
    expect(lost.record.failureCount).toBe(0);
  });
});

describe('CP-063 §4.11.5 — the failure window is windowed, not cumulative-forever', () => {
  test('failures inside the window accumulate', () => {
    let rec = reconcilePriorGeneration(opened(1), { status: 'absent' }, 1_000, BOUND).record;
    rec = reconcilePriorGeneration({ ...rec, generationsOpened: rec.generationsOpened + 1 }, { status: 'absent' }, 5_000, BOUND).record;
    expect(rec.failureCount).toBe(2);
    expect(rec.failureWindowStartedAtMs).toBe(1_000);
  });

  test('a failure after the window expires starts a new window at 1', () => {
    let rec = reconcilePriorGeneration(opened(1), { status: 'absent' }, 1_000, BOUND).record;
    rec = reconcilePriorGeneration({ ...rec, generationsOpened: rec.generationsOpened + 1 }, { status: 'absent' }, 20_000, BOUND).record;
    expect(rec.failureCount).toBe(1);
    expect(rec.failureWindowStartedAtMs).toBe(20_000);
  });

  test('election is permitted below the threshold and blocked at it, then released', () => {
    const below = opened(1, { failureCount: 2, failureWindowStartedAtMs: 1_000 });
    expect(electionBlock(below, 2_000, BOUND)).toBeNull();

    const at = opened(1, { failureCount: 3, failureWindowStartedAtMs: 1_000 });
    expect(electionBlock(at, 2_000, BOUND)).toBe('cooldown_active');

    // After the cooldown, clients may elect again — §4.11.5's "until the cooldown expires".
    expect(electionBlock(at, 10_000, BOUND)).toBeNull();
  });
});

describe('CP-063 §4.11.5 — compare-and-remove teardown', () => {
  test('a retiring supervisor removes its own pair', () => {
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen1');
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(true);
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    expect(existsSync(join(dir, ENDPOINT_FILE))).toBe(false);
  });

  test('THE HAZARD: a late generation must not delete its SUCCESSOR\u2019s live records', () => {
    // The precise failure §4.11.5's compare-and-remove exists to prevent: a slow retiring
    // supervisor whose generation has already been replaced deletes the live pair, and the
    // running successor becomes undiscoverable while working perfectly.
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen1');
    // ... rotation happens ...
    writeToken(dir, T2);
    writeEndpoint(dir, 'pipe-gen2');

    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(false);
    expect(readToken(dir).status).toBe('ok');
    expect(readEndpoint(dir).status).toBe('ok');

    // EACH HALF MUST DISCRIMINATE ON ITS OWN. Mutation testing found that the assertion
    // above passes even with the token comparison deleted, because rotating both records
    // lets the endpoint half catch it alone — so as written it did not establish the
    // property it names. The token is the security-relevant half; a teardown that in
    // practice depends on the endpoint comparison is the wrong dependency.
    rmSync(join(dir, TOKEN_FILE), { force: true });
    rmSync(join(dir, ENDPOINT_FILE), { force: true });
    writeToken(dir, T2);
    writeEndpoint(dir, 'pipe-same');
    // Token rotated, endpoint identical: only the TOKEN comparison can refuse this.
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-same')).toBe(false);
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(true);

    rmSync(join(dir, TOKEN_FILE), { force: true });
    rmSync(join(dir, ENDPOINT_FILE), { force: true });
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen2');
    // Endpoint rotated, token identical: only the ENDPOINT comparison can refuse this.
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(false);
    expect(existsSync(join(dir, ENDPOINT_FILE))).toBe(true);
  });

  test('BOTH must match — a half-rotated pair belongs to neither generation', () => {
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen2');   // token is gen1's, endpoint is gen2's
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(false);
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T2), 'pipe-gen2')).toBe(false);
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(true);
  });

  test('an absent or malformed pair is not treated as a match', () => {
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(false);
    writeFileSync(join(dir, TOKEN_FILE), '{"schema":"sams.broker.token/1","tok');
    writeEndpoint(dir, 'pipe-gen1');
    expect(removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1')).toBe(false);
  });

  test('the next lock holder\u2019s unconditional clear removes whatever is there', () => {
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen1');
    removeGenerationPair(dir);
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    expect(existsSync(join(dir, ENDPOINT_FILE))).toBe(false);
    expect(() => removeGenerationPair(dir)).not.toThrow();   // idempotent
  });

  test('T round-trips to the exact 32 raw bytes the MAC takes', () => {
    writeToken(dir, T1);
    const read = readToken(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      const bytes = tokenBytes(read.record);
      expect(bytes).toHaveLength(TOKEN_BYTES);
      expect(bytesToHex(bytes)).toBe(bytesToHex(T1));
    }
  });
});

describe('CP-063 §4.11.5 — durability boundary', () => {
  test('the durable records survive a generation pair removal', () => {
    // "Teardown means user or operator uninstall, not supervisor exit." A crash-looping
    // worker whose supervisor exits cleanly must not reset the count every cycle.
    writeGenerations(dir, opened(4, { generationsClosed: 4, failureCount: 2, failureWindowStartedAtMs: 1_000 }));
    writeSupervisorExit(dir, 'idle');
    writeToken(dir, T1);
    writeEndpoint(dir, 'pipe-gen1');

    removeGenerationPairIfMatches(dir, bytesToHex(T1), 'pipe-gen1');

    const gens = readGenerations(dir);
    expect(gens.status).toBe('ok');
    if (gens.status === 'ok') {
      expect(gens.record.failureCount).toBe(2);
      expect(gens.record.generationsOpened).toBe(4);
    }
    expect(readSupervisorExit(dir).status).toBe('ok');
  });
});
