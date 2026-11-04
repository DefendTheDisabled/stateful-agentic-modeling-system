/**
 * CP-063 Stage A — class-aware request queue (§9.1 items 6 and 17; §5, §5.1, §5.2, §4.5).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 33, Stage-A ordering step 7).
 *
 * ## Why this file runs in-process with a controlled clock
 *
 * §7.2a: *"Pure framing, queue, availability, service-class and corpus arms stay in-process
 * where possible."* `queue.ts` reads no clock and performs no I/O — every time-dependent entry
 * point takes `nowMs` — so the expiry boundary (§4.5) and the displacement mechanism (item 17)
 * are exercised exactly, with no sleep, no real process, and no flake.
 *
 * ## Every check carries a confusable negative
 *
 * The standing convention, and it is load-bearing here more than usual: almost every queue
 * assertion has a shape that a *degenerate* implementation also satisfies. "Foreground was
 * selected" passes on an implementation that only ever selects foreground. "A foreground
 * admission succeeded at the cap" passes on one with no cap at all. Each test below therefore
 * pairs its positive with a negative that the degenerate implementation would fail — and where
 * §9.1 names the control (item 17's *"with the reservation disabled, the same foreground
 * admission is refused"*), that exact control is the one used.
 */

import { describe, expect, test } from 'bun:test';
import { BINDING_COSTS, NEW_LLAMA_PER_ITEM_MS } from '../../src/embedding/binding-cost.js';

import {
  BrokerQueue,
  QueueInvariantError,
  type AdmissionRequest,
  type QueueConfig,
} from '../../src/embedding/broker/queue.js';
import {
  BACKGROUND_CLIENT_WAIT_MS,
  BATCH_TIMEOUT_BASE_MS,
  BATCH_TIMEOUT_MARGIN,
  CONSERVATIVE_CLASSIFICATION_BOUND_MS,
  CPU_Q8_BINDING,
  LARGEST_CLIENT_WIRE_BUDGET_MS,
  PROFILE_BATCH_COST,
  QUEUE_CHUNK_ITEMS,
  QUEUE_FOREGROUND_RESERVATION,
  QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
  QUEUE_GLOBAL_DEPTH_CAP,
  QUEUE_PER_CONNECTION_CAP,
  REMAINING_BUDGET_MAX_MS,
  SUPERVISOR_CUSTODY_DEADLINE_MS,
  admissionDeadlineMs,
  backgroundBudgetMs,
  batchTimeoutMs,
  chunkItemsFor,
  chunkWorstMs,
  foregroundBudgetMs,
  validateCustodyDeadlineMs,
} from '../../src/embedding/broker/constants.js';
import {
  EMBEDDING_DOCUMENT_TIMEOUT_MS,
  EMBEDDING_INIT_UNAVAILABLE_MS,
  EMBEDDING_MAX_BATCH_SIZE,
  EMBEDDING_QUERY_TIMEOUT_MS,
  EMBEDDING_STALL_UNAVAILABLE_MS,
} from '../../src/constants.js';
import { REQUEST_FRAME_MAX_BYTES } from '../../src/embedding/broker/framing.js';
import {
  MAX_BUDGET_MS,
  MIN_BUDGET_MS,
  type ServiceClass,
} from '../../src/embedding/broker/protocol.js';

/**
 * §4.5's ceiling as it stood before the Stage-B raise, restated here and **nowhere in
 * source** — the same discipline the affine formula gets above. Every arm that claims the
 * raise changed something compares against this; without it, "the budget is under the
 * ceiling" is satisfied by any ceiling at all.
 */
const PRE_CHANGE_REMAINING_BUDGET_MAX_MS = 60_000;

/* ------------------------------------------------------------------------- */
/* Harness                                                                    */
/* ------------------------------------------------------------------------- */

const FAR_FUTURE = 1_000_000;

const makeQueue = (overrides: Partial<QueueConfig> = {}): BrokerQueue =>
  new BrokerQueue({
    globalCap: 4,
    foregroundReservation: 2,
    perConnectionCap: 3,
    foregroundRunBeforeBackground: 2,
    chunkItemsFor: () => 3,
    ...overrides,
  });

let seq = 0;
const req = (over: Partial<AdmissionRequest> = {}): AdmissionRequest => ({
  parentId: over.parentId ?? `p${++seq}`,
  connectionId: over.connectionId ?? 'c1',
  serviceClass: over.serviceClass ?? 'foreground',
  itemCount: over.itemCount ?? 1,
  expiresAt: over.expiresAt ?? FAR_FUTURE,
  // Large by default so the B5 (b) compute rule never fires incidentally in an arm about
  // something else. Arms that mean to exercise it set it explicitly and small.
  computeBudgetMs: over.computeBudgetMs ?? FAR_FUTURE,
});

/** A vector whose first component tags its source item, so ordering is checkable. */
const vec = (tag: number): Float32Array => Float32Array.from([tag, 0, 0]);
const vecs = (...tags: number[]): Float32Array[] => tags.map(vec);
const tagsOf = (vs: readonly Float32Array[]): number[] => vs.map((v) => v[0]!);

/** Admit and assert it was admitted — most tests set up through this. */
const admitOk = (q: BrokerQueue, r: AdmissionRequest): void => {
  const outcome = q.admit(r);
  expect(outcome.admitted).toBe(true);
};

/* ------------------------------------------------------------------------- */
/* §5.2 provisional values and §4.7's reproduced formula                       */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.7 / §5.2 — the B5-measured batch timeout and the derived custody bound', () => {
  test('B5: the budget is base + measured per-item cost x N x margin', () => {
    // Run `b5-cpu-20260904-070724`: 300 ms/item at 2,048 chars on CPU/q8, base 2,000,
    // margin 1.5. Asserted as the composed number rather than recomputed from the parts,
    // so a change to any part has to be restated here deliberately.
    expect(batchTimeoutMs(1, CPU_Q8_BINDING)).toBe(2_450);
    expect(batchTimeoutMs(8, CPU_Q8_BINDING)).toBe(5_600);
    expect(batchTimeoutMs(32, CPU_Q8_BINDING)).toBe(16_400);
    expect(batchTimeoutMs(128, CPU_Q8_BINDING)).toBe(59_600);
    expect(() => batchTimeoutMs(0, CPU_Q8_BINDING)).toThrow(RangeError);
  });

  test('B5: the measured budget COVERS the measured cost at the worst input', () => {
    // The discriminating assertion, and the whole reason the formula changed. B4 measured a
    // 40-item batch exhausting 3,500 ms and returning all-null `timeout`; the affine formula
    // would give N=128 only 6,000 ms against a measured 38,257 ms median need.
    const MEASURED_MEDIAN_MS_128_AT_2048 = 38_257;
    expect(batchTimeoutMs(128, CPU_Q8_BINDING)).toBeGreaterThan(MEASURED_MEDIAN_MS_128_AT_2048);

    // CONFUSABLE NEGATIVE: the formula this replaced must FAIL the same requirement, or the
    // assertion above is satisfied by any large number and establishes nothing about the
    // change. This is the pre-change expression, restated here and nowhere in source.
    const affine = (n: number): number => Math.min(2_000 + 500 * Math.ceil(n / 16), 8_000);
    expect(affine(128)).toBeLessThan(MEASURED_MEDIAN_MS_128_AT_2048);
  });

  test('B5: an UNMEASURED binding refuses — absence is never a default', () => {
    // **The absent case MOVED when B1 measured the GPU, and moving it is the point.** This arm
    // used `webgpu/fp16` as its unmeasured binding on the reasoning that "no GPU has been
    // touched anywhere in this program". B1 touched one (run `b1gpu-20260905-013744`), so that
    // binding now has a measured row — and an arm left pointing at it would have gone on
    // reporting green while testing nothing about absence at all.
    //
    // `cpu/fp16` is the replacement because it is the same *kind* of thing the rule is about:
    // two valid union members that are not a tabled pair, which is exactly what a caller that
    // resolved the dtype independently would produce.
    const UNTABLED = 'cpu/fp16';
    expect(PROFILE_BATCH_COST.has(UNTABLED)).toBe(false);
    expect(() => batchTimeoutMs(128, UNTABLED)).toThrow(RangeError);

    // CONTROL: the refusal is about the ABSENT entry, not about every lookup failing — and it
    // now has two present bindings to make that point rather than one.
    expect(PROFILE_BATCH_COST.has(CPU_Q8_BINDING)).toBe(true);
    expect(PROFILE_BATCH_COST.has('webgpu/fp16')).toBe(true);
    expect(() => batchTimeoutMs(128, CPU_Q8_BINDING)).not.toThrow();
    expect(() => batchTimeoutMs(128, 'webgpu/fp16')).not.toThrow();
  });

  test('B5: every budget entry carries its measured, transferred or explicit policy basis', () => {
    // A constant without provenance is indistinguishable from a guess, which is the exact
    // failure `PROFILE_BATCH_COST` exists to prevent from recurring.
    //
    // **The predicate is "names the run that produced it", not "was produced by B5".** This
    // asserted `toContain('B5 run')`, which was true of the only row that existed and became
    // false the moment B1 measured a second one — a provenance rule that silently encoded
    // which stage did the measuring rather than that a measurement happened.
    expect(PROFILE_BATCH_COST.size).toBeGreaterThanOrEqual(2);
    for (const [binding, cost] of PROFILE_BATCH_COST) {
      expect(cost.perItemMs).toBeGreaterThan(0);
      if (binding === 'llamacpp-cuda-linux/q8_0') {
        // CP121 3.3.6: this is an explicitly transferred estimate, not a Linux
        // measurement. G2 must replace the qualification and this assertion.
        expect(cost.provenance).toContain('transferred provisionally');
        expect(cost.provenance).toContain('G1/G2 still owed');
        expect(cost.perItemMs).toBe(PROFILE_BATCH_COST.get('llamacpp-cuda/q8_0')!.perItemMs);
        continue;
      }
      if (binding === 'llamacpp-cuda/q8_0') {
        // CP-stm-108 G-F3B Arm C measured longest-input broker costs. The retained 325 ms deadline
        // basis is measured-sufficient (9a5e6460), not the earlier provisional native-HTTP estimate.
        expect(cost.provenance).toContain('perItemMs 325: measured-sufficient, kept as the deadline basis '
          + '(G-F3B Arm C, evidence/cp108/impl/g-f3b)');
        continue;
      }
      const policy = BINDING_COSTS.find(row => row.binding === binding && row.provenance.startsWith('CP-stm-122 '));
      if (policy) {
        // These are approved conservative deadline/timing bars, NOT a fabricated B5 measurement.
        expect(policy.provisional).toBe(true);
        expect(cost.perItemMs).toBe(NEW_LLAMA_PER_ITEM_MS);
        expect(cost.provenance).toContain('worst-input budget and timing bar, shared bounds preserved');
        continue;
      }
      // A stage label, a run identifier, and how the number was reduced from the samples.
      expect(cost.provenance).toMatch(/^B\d run [a-z0-9-]+;/u);
      expect(cost.provenance).toContain('median of 3 at 2048 chars');
      expect(binding).toMatch(/^[a-z0-9]+\/[a-z0-9]+$/u);
    }
    // The two rows are genuinely distinct measurements, not one value copied across bindings —
    // which is the failure "absence never defaults" exists to prevent, in its other direction.
    expect(PROFILE_BATCH_COST.get(CPU_Q8_BINDING)!.perItemMs)
      .not.toBe(PROFILE_BATCH_COST.get('webgpu/fp16')!.perItemMs);
    expect(PROFILE_BATCH_COST.get(CPU_Q8_BINDING)!.provenance)
      .not.toBe(PROFILE_BATCH_COST.get('webgpu/fp16')!.provenance);
  });

  test('the scalar rules are NOT the batch formula — this is Rev 24\u2019s exact defect', () => {
    // Rev 24 applied the batch formula to scalar documents. The defect it names survives the
    // B5 change: routing scalars through the batch bound still gives the wrong number.
    expect(EMBEDDING_DOCUMENT_TIMEOUT_MS).toBe(2_000);
    expect(batchTimeoutMs(1, CPU_Q8_BINDING)).not.toBe(EMBEDDING_DOCUMENT_TIMEOUT_MS);
    expect(EMBEDDING_QUERY_TIMEOUT_MS).toBe(200);
  });

  test('the budget never exceeds §4.5\u2019s remainingBudgetMs ceiling', () => {
    // §4.5 bounds the wire field at 1-120,000 (raised from 60,000 at Stage B). A budget above
    // it could not be SENT, so the clamp is a schema conformance requirement rather than a
    // comfort margin.
    for (const n of [1, 8, 32, 128, 200, 1_000]) {
      const ms = batchTimeoutMs(n, CPU_Q8_BINDING);
      expect(ms).toBeLessThanOrEqual(REMAINING_BUDGET_MAX_MS);
      expect(Number.isInteger(ms)).toBe(true);
    }
    // The clamp is REACHABLE, not decorative: far past any legal batch it binds exactly.
    expect(batchTimeoutMs(1_000, CPU_Q8_BINDING)).toBe(REMAINING_BUDGET_MAX_MS);
  });

  test('SENDER and ENFORCER hold the same §4.5 bound — the two literals cannot drift', () => {
    // `constants.ts` clamps outbound budgets; `protocol.ts` refuses inbound ones. They are two
    // literals because importing one into the other would drag `protocol.ts`'s closure into
    // every module that reaches `constants.ts` (see REMAINING_BUDGET_MAX_MS's note). This arm
    // is what makes them one bound: raise either alone and it fails.
    expect(REMAINING_BUDGET_MAX_MS).toBe(MAX_BUDGET_MS);
    expect(MAX_BUDGET_MS).toBe(120_000);
    expect(MIN_BUDGET_MS).toBe(1);
  });

  test('§4.5 ceiling raise: the clamp does NOT bind at any legal batch size', () => {
    // The load-bearing correction to the brief's premise. The old 60,000 ceiling was NOT
    // clamping the derived budget — 2,000 + ceil(300 x 128 x 1.5) = 59,600 < 60,000 — so the
    // raise moves no landed value. Restated here so a reader does not infer a behaviour change
    // that did not happen.
    expect(batchTimeoutMs(EMBEDDING_MAX_BATCH_SIZE, CPU_Q8_BINDING)).toBe(59_600);
    expect(batchTimeoutMs(EMBEDDING_MAX_BATCH_SIZE, CPU_Q8_BINDING))
      .toBeLessThan(PRE_CHANGE_REMAINING_BUDGET_MAX_MS);

    // CONFUSABLE NEGATIVE, and it is what the raise actually buys. `perItemMs` is the one
    // input a re-measurement moves. The cost at which the clamp begins to bind is
    // (ceiling - base) / (N x margin): 313 ms/item under the old ceiling, 615 under this one.
    // B5's WORST OBSERVED REPEAT implied 41,465 / 128 = 324 ms/item — above the old
    // threshold and below the new, so a repeat of that run would have clamped before and does
    // not now. Computed from the landed parts, so a change to base or margin restates it.
    const bindsAt = (ceilingMs: number): number =>
      (ceilingMs - BATCH_TIMEOUT_BASE_MS) / (EMBEDDING_MAX_BATCH_SIZE * BATCH_TIMEOUT_MARGIN);
    const WORST_OBSERVED_PER_ITEM_MS = 41_465 / EMBEDDING_MAX_BATCH_SIZE;
    expect(bindsAt(PRE_CHANGE_REMAINING_BUDGET_MAX_MS)).toBeLessThan(WORST_OBSERVED_PER_ITEM_MS);
    expect(bindsAt(REMAINING_BUDGET_MAX_MS)).toBeGreaterThan(WORST_OBSERVED_PER_ITEM_MS);
  });

  test('§4.5 ceiling raise: the SENDER can never emit a value the enforcer would refuse', () => {
    // The enforcer's own boundary pair lives with the parser it guards, in
    // `embedding-broker-framing.test.ts` (`remainingBudgetMs must be an integer in
    // [1, 120000]`). This is the sender half of the same pair: no input to the clamp — legal
    // batch size or absurd — produces a value outside what that parser accepts.
    for (const n of [1, 8, 32, 128, 1_000, 100_000]) {
      const ms = batchTimeoutMs(n, CPU_Q8_BINDING);
      expect(ms).toBeGreaterThanOrEqual(MIN_BUDGET_MS);
      expect(ms).toBeLessThanOrEqual(MAX_BUDGET_MS);
    }
  });

  test('the conservative bound is derived from the landed constants, and moved with B5 (b)', () => {
    const derived = Math.max(
      foregroundBudgetMs('query', 1, CPU_Q8_BINDING),
      foregroundBudgetMs('document', 1, CPU_Q8_BINDING),
      foregroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, CPU_Q8_BINDING),
    ) + EMBEDDING_STALL_UNAVAILABLE_MS;
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBe(derived);
    // 126,000 under the affine formula (§9.1 item 15, §13.3); 179,600 once B5 measured the
    // batch cost; 194,000 now that B5 (b)'s head-of-line allowance is on the wire. The custody
    // deadline MUST rise with the largest budget a caller can assert or it would terminate a
    // worker inside a legitimately slow dispatch — DD-20's guarantee turned into a
    // spurious-kill generator.
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBe(194_000);
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBeGreaterThan(179_600);

    // CONFUSABLE NEGATIVE: the PRE-CHANGE derivation must fail the same equality, or "it is
    // derived" is satisfied by a constant that merely happens to be large. Restated here and
    // nowhere in source.
    const preChange = Math.max(
      EMBEDDING_QUERY_TIMEOUT_MS,
      EMBEDDING_DOCUMENT_TIMEOUT_MS,
      batchTimeoutMs(EMBEDDING_MAX_BATCH_SIZE, CPU_Q8_BINDING),
    ) + EMBEDDING_STALL_UNAVAILABLE_MS;
    expect(preChange).toBe(179_600);
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).not.toBe(preChange);
  });

  test('the margin over the wire ceiling IS our own largest budget — the identity, not a number', () => {
    // §4.5 lets any peer assert up to `REMAINING_BUDGET_MAX_MS`, and `supervisor.ts` turns
    // that into `receivedAt + remainingBudgetMs`. The custody deadline must exceed it or a
    // peer could assert a deadline the supervisor would not honour.
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBeGreaterThan(REMAINING_BUDGET_MAX_MS);

    // The relationship rather than the value: because the bound is
    // `LARGEST_CLIENT_WIRE_BUDGET_MS + EMBEDDING_STALL_UNAVAILABLE_MS` and the stall term
    // equals the ceiling exactly, the margin is always our own largest budget. It was 119,600
    // at Stage A and 59,600 after B5; asserting the identity is what survives the next move.
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS - REMAINING_BUDGET_MAX_MS)
      .toBe(LARGEST_CLIENT_WIRE_BUDGET_MS);
    expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74_000);
    expect(EMBEDDING_STALL_UNAVAILABLE_MS).toBe(REMAINING_BUDGET_MAX_MS);
  });

  test('B5 (b): the head-of-line allowance is DERIVED from the measured table', () => {
    // The quantity a request can be stuck behind: one dispatched chunk at §4.5's worst input,
    // carrying the same 1.5x margin `batchTimeoutMs` uses.
    expect(chunkWorstMs(CPU_Q8_BINDING)).toBe(14_400);
    expect(chunkWorstMs(CPU_Q8_BINDING)).toBe(Math.ceil(
      PROFILE_BATCH_COST.get(CPU_Q8_BINDING)!.perItemMs * QUEUE_CHUNK_ITEMS * BATCH_TIMEOUT_MARGIN,
    ));

    // CONFUSABLE NEGATIVE, and it is a correction rather than a hypothetical. The first
    // revision of this allowance omitted the margin — 300 x 32 = 9,600 — on the reasoning that
    // `perItemMs` was already a rounded-up worst median. Run `b5-fg-remedy-20260904-104813`
    // measured that wrong: at 9,600 three of four foreground `query` probes timed out. The
    // unmargined value is restated here and nowhere in source, so "the allowance is big
    // enough" cannot be satisfied by the value that was measured too small.
    const UNMARGINED_ALLOWANCE_MS = PROFILE_BATCH_COST.get(CPU_Q8_BINDING)!.perItemMs
      * QUEUE_CHUNK_ITEMS;
    expect(UNMARGINED_ALLOWANCE_MS).toBe(9_600);
    expect(chunkWorstMs(CPU_Q8_BINDING)).toBeGreaterThan(UNMARGINED_ALLOWANCE_MS);

    // Absence refuses; it never defaults — the same rule `batchTimeoutMs` follows, and for the
    // same reason: an allowance derived from one binding is a fabricated measurement on another.
    //
    // The absent case moved off `webgpu/fp16` when B1 measured it (see the UNMEASURED-binding
    // arm above); `cpu/fp16` is untabled and carries the property this line is about.
    expect(() => chunkWorstMs('cpu/fp16')).toThrow(RangeError);
    // CONTROL: the refusal is the absent entry, not every lookup failing.
    expect(() => chunkWorstMs(CPU_Q8_BINDING)).not.toThrow();
    expect(() => chunkWorstMs('webgpu/fp16')).not.toThrow();

    // And the GPU allowance is derived from ITS OWN row, not from CPU's — the same derivation
    // applied to a different measurement, which is what "DERIVED from the measured table"
    // means once the table has more than one row.
    expect(chunkWorstMs('webgpu/fp16')).toBe(Math.ceil(
      PROFILE_BATCH_COST.get('webgpu/fp16')!.perItemMs * QUEUE_CHUNK_ITEMS * BATCH_TIMEOUT_MARGIN,
    ));
    expect(chunkWorstMs('webgpu/fp16')).not.toBe(chunkWorstMs(CPU_Q8_BINDING));
  });

  test('B5 (b): the foreground budget COVERS one chunk — the scalar budgets did NOT', () => {
    // **The bar is the head-of-line wait as MEASURED THROUGH THE SUPERVISOR, not the chunk's
    // worker-boundary inference time.** B5-cpu measured the 32 x 2,048 chunk at 9,062.47 ms at
    // the worker boundary and its own deviation 4 warns that figure "excludes queueing and the
    // 32-item chunk dispatch overhead that a real `document_batch` incurs". Run
    // `b5-fg-remedy-20260904-104813` measured the quantity that actually matters — what a
    // foreground caller waits — at 10,591-11,436 ms for probes that were SERVED. Both numbers
    // are restated here and nowhere in source.
    const CHUNK_MS_AT_WORKER_BOUNDARY = 9_062;
    const WORST_SERVED_HEAD_OF_LINE_MS = 11_436;
    // **A CENSORED observation, and it is recorded as censored rather than as a maximum.** One
    // `document_batch(1)` probe timed out at 12,054.55 ms against its 12,050 ms budget, so its
    // true wait is strictly greater than this and unknown. Using the largest *served* value as
    // "the worst" would understate the quantity; the budget has to clear this one too.
    const CENSORED_WAIT_EXCEEDS_MS = 12_054;
    expect(WORST_SERVED_HEAD_OF_LINE_MS).toBeGreaterThan(CHUNK_MS_AT_WORKER_BOUNDARY);
    expect(CENSORED_WAIT_EXCEEDS_MS).toBeGreaterThan(WORST_SERVED_HEAD_OF_LINE_MS);

    expect(foregroundBudgetMs('query', 1, CPU_Q8_BINDING)).toBe(14_600);
    expect(foregroundBudgetMs('document', 1, CPU_Q8_BINDING)).toBe(16_400);
    expect(foregroundBudgetMs('document_batch', 1, CPU_Q8_BINDING)).toBe(16_850);
    expect(foregroundBudgetMs('document_batch', 128, CPU_Q8_BINDING)).toBe(74_000);

    // THE DISCRIMINATING SET, and it is the whole finding. Each landed budget exceeds the worst
    // head-of-line wait actually observed; each PRE-CHANGE budget must FAIL that comparison, or
    // "the budget covers a chunk" is satisfied by any large number and establishes nothing.
    // The 9,600 allowance is in the list because it is the value this pass measured too small —
    // a correction, not a hypothetical.
    for (const [kind, n, preChange] of [
      ['query', 1, EMBEDDING_QUERY_TIMEOUT_MS],
      ['document', 1, EMBEDDING_DOCUMENT_TIMEOUT_MS],
      ['document_batch', 1, batchTimeoutMs(1, CPU_Q8_BINDING)],
    ] as const) {
      // The landed budget clears even the censored observation.
      expect(foregroundBudgetMs(kind, n, CPU_Q8_BINDING))
        .toBeGreaterThan(CENSORED_WAIT_EXCEEDS_MS);
      // Every pre-remedy budget fails against the wait that was actually observed.
      expect(preChange).toBeLessThan(WORST_SERVED_HEAD_OF_LINE_MS);
    }

    // **The margin's own discriminator, stated per kind because the blanket claim is FALSE.**
    // The unmargined 9,600 allowance did not fail everywhere: it failed `query` outright — 3 of
    // 4 probes timed out at 9,800 — while `document` (11,600) and `document_batch(1)` (12,050)
    // sat on a knife-edge, one document probe returning at 11,436 with 164 ms to spare and one
    // batch probe timing out at 12,054. Asserting "the unmargined budget fails" for all three
    // would be untrue of two of them, so the claim is made where it holds and the knife-edge is
    // asserted as a knife-edge.
    const unmargined = (base: number): number => base + 9_600;

    // `query` failed outright — its unmargined budget sits below a wait we watched complete.
    expect(unmargined(EMBEDDING_QUERY_TIMEOUT_MS)).toBe(9_800);
    expect(unmargined(EMBEDDING_QUERY_TIMEOUT_MS)).toBeLessThan(WORST_SERVED_HEAD_OF_LINE_MS);

    // `document_batch(1)` also failed: a probe timed out AT its unmargined budget, so the wait
    // it was measuring exceeded that budget.
    expect(unmargined(batchTimeoutMs(1, CPU_Q8_BINDING))).toBe(12_050);
    expect(unmargined(batchTimeoutMs(1, CPU_Q8_BINDING))).toBeLessThan(CENSORED_WAIT_EXCEEDS_MS);

    // `document` survived — and only just. A bound that clears the observation by 164 ms is a
    // coincidence, not a margin, and that is the argument for the 1.5x rather than a claim that
    // every unmargined budget failed.
    const documentSlackMs = unmargined(EMBEDDING_DOCUMENT_TIMEOUT_MS) - WORST_SERVED_HEAD_OF_LINE_MS;
    expect(documentSlackMs).toBe(164);
    expect(foregroundBudgetMs('document', 1, CPU_Q8_BINDING) - WORST_SERVED_HEAD_OF_LINE_MS)
      .toBeGreaterThan(4_000);

    // The allowance is exactly what separates them — not a coincidence of two numbers.
    expect(foregroundBudgetMs('query', 1, CPU_Q8_BINDING) - EMBEDDING_QUERY_TIMEOUT_MS)
      .toBe(chunkWorstMs(CPU_Q8_BINDING));
  });

  test('B5 (b): the background budget is the COMPUTE budget — unchanged in value', () => {
    // Background carries no queueing allowance and needs none: `queue.ts` charges only its own
    // dispatch time against it. So the numbers on the wire are exactly §4.7's.
    expect(backgroundBudgetMs('query', 1, CPU_Q8_BINDING)).toBe(EMBEDDING_QUERY_TIMEOUT_MS);
    expect(backgroundBudgetMs('document', 1, CPU_Q8_BINDING)).toBe(EMBEDDING_DOCUMENT_TIMEOUT_MS);
    expect(backgroundBudgetMs('document_batch', 128, CPU_Q8_BINDING))
      .toBe(batchTimeoutMs(128, CPU_Q8_BINDING));

    // CONFUSABLE NEGATIVE: the two classes must actually differ, or a single-budget
    // implementation passes every arm above.
    for (const [kind, n] of [['query', 1], ['document', 1], ['document_batch', 128]] as const) {
      expect(foregroundBudgetMs(kind, n, CPU_Q8_BINDING))
        .toBe(backgroundBudgetMs(kind, n, CPU_Q8_BINDING) + chunkWorstMs(CPU_Q8_BINDING));
    }
  });

  test('B5 (b): the caller\u2019s background wait is a LIVENESS bound, not its budget', () => {
    // A background request is never stale, so its local timer bounds only the peer being gone
    // or wedged — which is what §4.10's custody deadline already names.
    expect(BACKGROUND_CLIENT_WAIT_MS).toBe(SUPERVISOR_CUSTODY_DEADLINE_MS);

    // The discriminating relation: it must EXCEED the largest compute budget a background
    // caller can send, or the client would still abandon work the supervisor is doing — the
    // defect measured at 59,621 ms with two parents completing at ~63 s and ~72 s.
    expect(BACKGROUND_CLIENT_WAIT_MS)
      .toBeGreaterThan(backgroundBudgetMs('document_batch', 128, CPU_Q8_BINDING));
    expect(BACKGROUND_CLIENT_WAIT_MS).toBeGreaterThan(REMAINING_BUDGET_MAX_MS);
  });

  test('B5 (b): the admission deadline is class-dependent — one field apart', () => {
    const receivedAt = 1_000_000;
    const budgetMs = 2_000;

    // Foreground: §4.5 exactly. The caller's budget IS its wall clock.
    expect(admissionDeadlineMs('foreground', receivedAt, budgetMs))
      .toBe(receivedAt + budgetMs);

    // Background: held for as long as its caller actually waits, not for its compute budget.
    expect(admissionDeadlineMs('background', receivedAt, budgetMs))
      .toBe(receivedAt + BACKGROUND_CLIENT_WAIT_MS);
    expect(admissionDeadlineMs('background', receivedAt, budgetMs))
      .toBeGreaterThan(admissionDeadlineMs('foreground', receivedAt, budgetMs));

    // The `max` is REACHABLE, not decorative: a budget above the retention bound wins. No
    // legal wire value reaches this today (the ceiling is 120,000), which is exactly why the
    // branch needs an arm rather than a reader's trust.
    const huge = BACKGROUND_CLIENT_WAIT_MS + 1_000;
    expect(admissionDeadlineMs('background', receivedAt, huge)).toBe(receivedAt + huge);
  });

  test('EMBEDDING_INIT_UNAVAILABLE_MS is excluded — it is a notification deadline', () => {
    // §4.10 / CP-062 §6.15: it never cancels the operation it observes, so it sets no custody
    // floor. Were it inside the max(), the bound would be 30 minutes and useless. This is the
    // discriminating assertion: it fails if someone adds it to the maximum.
    expect(EMBEDDING_INIT_UNAVAILABLE_MS).toBeGreaterThan(CONSERVATIVE_CLASSIFICATION_BOUND_MS);
  });
});

describe('CP-063 §9.1 item 15 (validator half) — the pure custody-deadline validator', () => {
  test('accepts exactly at the bound and rejects one millisecond below it', () => {
    const at = validateCustodyDeadlineMs(CONSERVATIVE_CLASSIFICATION_BOUND_MS);
    expect(at.ok).toBe(true);

    const below = validateCustodyDeadlineMs(CONSERVATIVE_CLASSIFICATION_BOUND_MS - 1);
    expect(below.ok).toBe(false);
    if (!below.ok) expect(below.rejection).toBe('below_conservative_classification_bound');
  });

  test('the provisional supervisor deadline satisfies its own validator', () => {
    expect(validateCustodyDeadlineMs(SUPERVISOR_CUSTODY_DEADLINE_MS).ok).toBe(true);
    expect(SUPERVISOR_CUSTODY_DEADLINE_MS).toBeGreaterThanOrEqual(CONSERVATIVE_CLASSIFICATION_BOUND_MS);
  });

  test('rejects non-positive, non-integer and non-numeric deadlines', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '126000', null, undefined]) {
      const r = validateCustodyDeadlineMs(bad as unknown);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.rejection).toBe('not_a_positive_integer');
    }
  });

  test('the provisional §5.2 cap relationships hold', () => {
    // §5: `1 <= perConnectionCap < globalCap` — equality would enforce nothing.
    expect(QUEUE_PER_CONNECTION_CAP).toBeGreaterThanOrEqual(1);
    expect(QUEUE_PER_CONNECTION_CAP).toBeLessThan(QUEUE_GLOBAL_DEPTH_CAP);
    expect(QUEUE_FOREGROUND_RESERVATION).toBeGreaterThan(0);
    expect(QUEUE_FOREGROUND_RESERVATION).toBeLessThanOrEqual(QUEUE_GLOBAL_DEPTH_CAP);
  });
});

describe('CP-063 §5 — construction refuses configurations that enforce nothing', () => {
  test('perConnectionCap equal to globalCap is refused', () => {
    expect(() => makeQueue({ globalCap: 4, perConnectionCap: 4 })).toThrow(QueueInvariantError);
  });

  test('a reservation larger than the cap, and a non-positive cap, are refused', () => {
    expect(() => makeQueue({ globalCap: 4, foregroundReservation: 5 })).toThrow(QueueInvariantError);
    expect(() => makeQueue({ globalCap: 0, perConnectionCap: 1 })).toThrow(QueueInvariantError);
  });

  test('a valid configuration constructs — the positive control for the three above', () => {
    expect(() => makeQueue()).not.toThrow();
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 6 — selection                                                     */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 6 — foreground is selected ahead of background between dispatches', () => {
  test('with both waiting, foreground goes first', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'bg', serviceClass: 'background' }));
    admitOk(q, req({ parentId: 'fg', serviceClass: 'foreground' }));

    const sel = q.selectNext(0);
    expect(sel.dispatch?.parentId).toBe('fg');
  });

  test('CONFUSABLE NEGATIVE: with only background waiting, background is selected', () => {
    // Fails an implementation that selects foreground or nothing — which the test above
    // would not distinguish from a correct one.
    const q = makeQueue();
    admitOk(q, req({ parentId: 'bg', serviceClass: 'background' }));

    const sel = q.selectNext(0);
    expect(sel.dispatch?.parentId).toBe('bg');
    expect(sel.dispatch?.serviceClass).toBe('background');
  });

  test('only one dispatch is in flight at a time (§5)', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'a' }));
    admitOk(q, req({ parentId: 'b' }));

    expect(q.selectNext(0).dispatch?.parentId).toBe('a');
    expect(q.selectNext(0).dispatch).toBeNull();          // 'a' still in flight
    expect(q.inFlight()?.parentId).toBe('a');

    q.chunkSucceeded('a', vecs(1));
    expect(q.selectNext(0).dispatch?.parentId).toBe('b'); // freed
  });
});

describe('CP-063 §9.1 item 6 — the background progress bound after a foreground run', () => {
  // Each parent gets its own connection: these tests are about SELECTION, so the
  // per-connection cap must not be what limits them. (It silently did on first run — every
  // parent defaulted to one connection and the fourth admission was refused before selection
  // was ever reached, which is why the failures landed on `admitOk` rather than an ordering
  // assertion.)
  test('after the bounded run, one background chunk is taken though foreground remain', () => {
    const q = makeQueue({ foregroundRunBeforeBackground: 2 });
    for (const id of ['f1', 'f2', 'f3']) {
      admitOk(q, req({ parentId: id, connectionId: `c-${id}`, serviceClass: 'foreground' }));
    }
    admitOk(q, req({ parentId: 'bg', connectionId: 'c-bg', serviceClass: 'background' }));

    const picked: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = q.selectNext(0).dispatch!;
      picked.push(d.parentId);
      q.chunkSucceeded(d.parentId, vecs(1));
    }
    // Two foreground, then the anti-starvation exception fires even though f3 is waiting.
    expect(picked).toEqual(['f1', 'f2', 'bg']);
    expect(q.queuedIds('foreground')).toEqual(['f3']);
  });

  test('CONFUSABLE NEGATIVE: with a high run bound, the same sequence never yields to background', () => {
    // Proves the switch above was caused by the bound, not by chance or by round-robin.
    const q = makeQueue({ foregroundRunBeforeBackground: 100 });
    for (const id of ['f1', 'f2', 'f3']) {
      admitOk(q, req({ parentId: id, connectionId: `c-${id}`, serviceClass: 'foreground' }));
    }
    admitOk(q, req({ parentId: 'bg', connectionId: 'c-bg', serviceClass: 'background' }));

    const picked: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = q.selectNext(0).dispatch!;
      picked.push(d.parentId);
      q.chunkSucceeded(d.parentId, vecs(1));
    }
    expect(picked).toEqual(['f1', 'f2', 'f3']);
    expect(q.queuedIds('background')).toEqual(['bg']);
  });

  test('the run counter resets after a background chunk', () => {
    const q = makeQueue({ globalCap: 8, foregroundRunBeforeBackground: 2 });
    for (const id of ['f1', 'f2', 'f3', 'f4']) {
      admitOk(q, req({ parentId: id, connectionId: `c-${id}`, serviceClass: 'foreground' }));
    }
    admitOk(q, req({ parentId: 'b1', connectionId: 'c-b1', serviceClass: 'background' }));
    admitOk(q, req({ parentId: 'b2', connectionId: 'c-b2', serviceClass: 'background' }));

    const picked: string[] = [];
    for (let i = 0; i < 6; i++) {
      const d = q.selectNext(0).dispatch!;
      picked.push(d.parentId);
      q.chunkSucceeded(d.parentId, vecs(1));
    }
    expect(picked).toEqual(['f1', 'f2', 'b1', 'f3', 'f4', 'b2']);
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 6 — chunking                                                      */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 6 / §5 — chunking before native entry', () => {
  test('a large batch is split into bounded chunks with contiguous offsets', () => {
    const q = makeQueue({ chunkItemsFor: () => 3 });
    admitOk(q, req({ parentId: 'big', itemCount: 8 }));

    const seen: Array<{ i: number; off: number; n: number }> = [];
    for (let i = 0; i < 3; i++) {
      const d = q.selectNext(0).dispatch!;
      seen.push({ i: d.chunkIndex, off: d.offset, n: d.count });
      q.chunkSucceeded('big', vecs(...Array.from({ length: d.count }, (_, k) => d.offset + k)));
    }
    expect(seen).toEqual([
      { i: 0, off: 0, n: 3 },
      { i: 1, off: 3, n: 3 },
      { i: 2, off: 6, n: 2 },   // remainder, never over-reads
    ]);
  });

  test('CONFUSABLE NEGATIVE: a batch under the chunk size dispatches whole', () => {
    // Fails an implementation that always splits, which the test above would not catch.
    const q = makeQueue({ chunkItemsFor: () => 3 });
    admitOk(q, req({ parentId: 'small', itemCount: 2 }));

    const d = q.selectNext(0).dispatch!;
    expect({ i: d.chunkIndex, off: d.offset, n: d.count }).toEqual({ i: 0, off: 0, n: 2 });
    expect(q.chunkSucceeded('small', vecs(0, 1)).kind).toBe('complete');
  });

  test('all chunks charge ONE parent — chunking cannot multiply a client\u2019s occupancy', () => {
    const q = makeQueue({ chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'big', connectionId: 'c1', itemCount: 6 }));

    for (let i = 0; i < 2; i++) {
      const d = q.selectNext(0).dispatch!;
      expect(q.outstandingFor('c1')).toBe(1);      // mid-flight, still one
      q.chunkSucceeded('big', vecs(...Array.from({ length: d.count }, (_, k) => k)));
      expect(q.outstandingFor('c1')).toBe(1);      // between chunks, still one
    }
    expect(q.occupancy()).toBe(1);
  });

  test('a requeued chunk carries the parent\u2019s ORIGINAL deadline, never a refreshed one', () => {
    const q = makeQueue({ chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'big', itemCount: 4, expiresAt: 500 }));

    const first = q.selectNext(0).dispatch!;
    expect(first.expiresAt).toBe(500);
    q.chunkSucceeded('big', vecs(0, 1));

    const second = q.selectNext(100).dispatch!;    // clock advanced between dispatches
    expect(second.expiresAt).toBe(500);            // not 600, not now+budget
  });

  test('vectors accumulate across chunks in input order', () => {
    const q = makeQueue({ chunkItemsFor: () => 3 });
    admitOk(q, req({ parentId: 'big', itemCount: 8 }));

    let final: readonly Float32Array[] = [];
    for (let i = 0; i < 3; i++) {
      const d = q.selectNext(0).dispatch!;
      const out = q.chunkSucceeded('big', vecs(...Array.from({ length: d.count }, (_, k) => d.offset + k)));
      if (out.kind === 'complete') final = out.vectors;
    }
    expect(tagsOf(final)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test('a chunk returning the wrong vector count throws — our bug, not a peer\u2019s', () => {
    const q = makeQueue({ chunkItemsFor: () => 3 });
    admitOk(q, req({ parentId: 'big', itemCount: 8 }));
    q.selectNext(0);
    expect(() => q.chunkSucceeded('big', vecs(0, 1))).toThrow(QueueInvariantError);
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 6 — expiry (§4.5 receiver-clock rule)                             */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 6 / §4.5 — expiry happens before dispatch, never after', () => {
  test('the boundary: one millisecond before expiresAt dispatches; at expiresAt it drops', () => {
    const early = makeQueue();
    admitOk(early, req({ parentId: 'p', expiresAt: 500 }));
    const a = early.selectNext(499);
    expect(a.expired).toHaveLength(0);
    expect(a.dispatch?.parentId).toBe('p');

    const late = makeQueue();
    admitOk(late, req({ parentId: 'p', expiresAt: 500 }));
    const b = late.selectNext(500);
    expect(b.dispatch).toBeNull();
    expect(b.expired.map((e) => e.parentId)).toEqual(['p']);
    expect(b.expired[0]!.reason).toBe('timeout');
  });

  test('an expired request is dropped in the SAME call that dispatches a live one', () => {
    // This is what "dropped at selection, not after dispatch" means: the expired parent never
    // becomes a dispatch, and the live one is not delayed a round by it.
    const q = makeQueue();
    admitOk(q, req({ parentId: 'stale', expiresAt: 100 }));
    admitOk(q, req({ parentId: 'live', expiresAt: FAR_FUTURE }));

    const sel = q.selectNext(200);
    expect(sel.expired.map((e) => e.parentId)).toEqual(['stale']);
    expect(sel.dispatch?.parentId).toBe('live');
  });

  test('CONFUSABLE NEGATIVE: a far-future deadline is untouched by the same call', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'live', expiresAt: FAR_FUTURE }));
    const sel = q.selectNext(999_999);
    expect(sel.expired).toHaveLength(0);
    expect(sel.dispatch?.parentId).toBe('live');
  });

  test('a DISPATCHING parent is not expired mid-flight — DD-20: native work is not cancellable', () => {
    const q = makeQueue({ chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'p', itemCount: 4, expiresAt: 500 }));

    const d = q.selectNext(0).dispatch!;
    expect(d.count).toBe(2);

    // Clock passes the deadline while the chunk is inside native work.
    const during = q.selectNext(900);
    expect(during.expired).toHaveLength(0);        // not expired: it is not in a deque
    expect(during.dispatch).toBeNull();            // and nothing else may dispatch

    // The result is still accepted; the deadline applies again once it is requeued.
    expect(q.chunkSucceeded('p', vecs(0, 1)).kind).toBe('more');
    const after = q.selectNext(901);
    expect(after.expired.map((e) => e.parentId)).toEqual(['p']);
    expect(after.dispatch).toBeNull();
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 6 — the two caps, each independently                              */
/* ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------- */
/* B5 (b) — the class-dependent expiry                                         */
/* ------------------------------------------------------------------------- */

describe('CP-063 B5 (b) — queueing is not charged to a background parent', () => {
  /** Well below {@link FAR_FUTURE}, so an arm that means "no deadline" gets one. */
  const RECEIVED_AT = 10_000;
  const BUDGET_MS = 2_000;

  /** Composed through `admissionDeadlineMs` — the rule `supervisor.ts` calls, not a copy of
   *  it. A test that restated the derivation would pass on any implementation of it. */
  const admissionFor = (
    serviceClass: ServiceClass,
    parentId: string,
    over: Partial<AdmissionRequest> = {},
  ): AdmissionRequest => req({
    parentId,
    serviceClass,
    expiresAt: admissionDeadlineMs(serviceClass, RECEIVED_AT, BUDGET_MS),
    computeBudgetMs: BUDGET_MS,
    ...over,
  });

  test('a FOREGROUND parent held past its budget IS expired before dispatch', () => {
    const q = makeQueue();
    admitOk(q, admissionFor('foreground', 'f'));

    const sel = q.selectNext(RECEIVED_AT + BUDGET_MS);
    expect(sel.dispatch).toBeNull();
    expect(sel.expired.map((e) => [e.parentId, e.reason])).toEqual([['f', 'timeout']]);
  });

  test('THE PAIR: a BACKGROUND parent at the same instant is dispatched, not expired', () => {
    // Same budget, same admission instant, same queue — `serviceClass` is the only difference,
    // so "the queue was simply slow to expire" cannot explain it.
    const q = makeQueue();
    admitOk(q, admissionFor('background', 'b'));

    const sel = q.selectNext(RECEIVED_AT + BUDGET_MS);
    expect(sel.expired).toEqual([]);
    expect(sel.dispatch?.parentId).toBe('b');
    // And it reached dispatch having done no work: the budget is intact because waiting is
    // not charged to it.
    expect(q.computeMsFor('b')).toBe(0);
  });

  test('50x the compute budget spent QUEUED expires nothing and charges nothing', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'f', expiresAt: FAR_FUTURE, computeBudgetMs: FAR_FUTURE }));
    admitOk(q, admissionFor('background', 'b'));

    // Foreground is selected first (§9.1 item 6) and occupies the worker.
    expect(q.selectNext(RECEIVED_AT).dispatch?.parentId).toBe('f');

    // 100,000 ms pass with 'b' queued behind that in-flight chunk — fifty times its budget.
    const long = RECEIVED_AT + 100_000;
    const held = q.selectNext(long);
    expect(held.expired).toEqual([]);
    expect(q.computeMsFor('b')).toBe(0);

    // And it still runs when the worker frees.
    q.chunkSucceeded('f', vecs(0));
    const after = q.selectNext(long + 1);
    expect(after.expired).toEqual([]);
    expect(after.dispatch?.parentId).toBe('b');
  });

  test('DISPATCH time IS charged — a background parent past its compute budget expires', () => {
    // The other half, and it is what keeps `remainingBudgetMs` meaningful for this class.
    // Without it the field would have no effect on background work at all and the arm above
    // would be satisfied by a queue that never expires background for any reason.
    const q = makeQueue({ chunkItemsFor: () => 1 });
    admitOk(q, admissionFor('background', 'b', { itemCount: 3 }));

    expect(q.selectNext(RECEIVED_AT).dispatch?.count).toBe(1);
    expect(q.chunkSucceeded('b', vecs(0)).kind).toBe('more');

    // 1,200 ms of dispatch, inside the 2,000 ms budget: it runs again.
    const second = q.selectNext(RECEIVED_AT + 1_200);
    expect(q.computeMsFor('b')).toBe(1_200);
    expect(second.expired).toEqual([]);
    expect(second.dispatch?.parentId).toBe('b');
    expect(q.chunkSucceeded('b', vecs(1)).kind).toBe('more');

    // 900 ms more — 2,100 of its own compute, past the budget. Its retention deadline is
    // 194,000 ms away, so this is the compute rule firing and nothing else could have.
    const third = q.selectNext(RECEIVED_AT + 2_100);
    expect(q.computeMsFor('b')).toBe(2_100);
    expect(third.dispatch).toBeNull();
    expect(third.expired.map((e) => [e.parentId, e.reason])).toEqual([['b', 'timeout']]);
  });

  test('§4.7 suspend: a background parent across a multi-hour jump STILL expires', () => {
    // The obligation that put the class-dependence in the DEADLINE rather than in the expiry
    // rule. Skipping the background deque in the pre-dispatch drop — the obvious reading of
    // "background budgets start at dispatch" — would leave this class with no finite deadline,
    // so a parent outstanding across a suspend would be dispatched to a worker whose caller
    // left hours ago. That is §4.7's named failure surviving in one class.
    const q = makeQueue();
    admitOk(q, admissionFor('background', 'b'));

    const sel = q.selectNext(RECEIVED_AT + 3 * 60 * 60 * 1_000);
    expect(sel.dispatch).toBeNull();
    expect(sel.expired.map((e) => [e.parentId, e.reason])).toEqual([['b', 'timeout']]);
  });

  test('CONTROL: one millisecond inside the retention bound it is still dispatched', () => {
    // Without this the arm above passes on a queue that expires background immediately —
    // which is the defect being removed, not the property being kept.
    const q = makeQueue();
    admitOk(q, admissionFor('background', 'b'));

    const sel = q.selectNext(RECEIVED_AT + BACKGROUND_CLIENT_WAIT_MS - 1);
    expect(sel.expired).toEqual([]);
    expect(sel.dispatch?.parentId).toBe('b');
  });
});

describe('CP-063 §9.1 item 6 — the global depth cap and the per-connection cap each refuse', () => {
  test('the GLOBAL cap refuses, with the per-connection cap far from binding', () => {
    // Four connections, one request each: no client is near perConnectionCap (3), so only the
    // global cap can be what refuses.
    const q = makeQueue({ globalCap: 4, perConnectionCap: 3, foregroundReservation: 0 });
    for (let i = 0; i < 4; i++) {
      admitOk(q, req({ parentId: `p${i}`, connectionId: `conn${i}`, serviceClass: 'background' }));
    }
    expect(q.occupancy()).toBe(4);

    const refused = q.admit(req({ parentId: 'over', connectionId: 'conn9', serviceClass: 'background' }));
    expect(refused.admitted).toBe(false);
    if (!refused.admitted) {
      expect(refused.reason).toBe('queue_full');
      expect(refused.cause).toBe('global_cap');
    }
  });

  test('the PER-CONNECTION cap refuses, with the global cap far from binding', () => {
    // Global cap 16, one client sending 4: only the per-connection cap (3) can refuse.
    const q = makeQueue({ globalCap: 16, perConnectionCap: 3 });
    for (let i = 0; i < 3; i++) admitOk(q, req({ parentId: `p${i}`, connectionId: 'busy' }));
    expect(q.occupancy()).toBe(3);

    const refused = q.admit(req({ parentId: 'over', connectionId: 'busy' }));
    expect(refused.admitted).toBe(false);
    if (!refused.admitted) {
      expect(refused.reason).toBe('queue_full');
      expect(refused.cause).toBe('per_connection_cap');
    }
  });

  test('CONFUSABLE NEGATIVE: a different connection is admitted at that same moment', () => {
    // Fails an implementation whose "per-connection" cap is really a global one.
    const q = makeQueue({ globalCap: 16, perConnectionCap: 3 });
    for (let i = 0; i < 3; i++) admitOk(q, req({ parentId: `p${i}`, connectionId: 'busy' }));

    const other = q.admit(req({ parentId: 'other', connectionId: 'idle' }));
    expect(other.admitted).toBe(true);
  });

  test('a settled-but-unreleased parent frees DEPTH but still holds its client\u2019s slot', () => {
    // §5 counts a parent outstanding until its response is written; the depth cap is a memory
    // bound and settled text is already discarded. The two counts legitimately differ.
    const q = makeQueue({ globalCap: 4, perConnectionCap: 3 });
    admitOk(q, req({ parentId: 'p', connectionId: 'c1', itemCount: 1 }));
    q.selectNext(0);
    expect(q.chunkSucceeded('p', vecs(0)).kind).toBe('complete');

    expect(q.occupancy()).toBe(0);            // depth freed: no text held
    expect(q.outstandingFor('c1')).toBe(1);   // still the client's, until released
    expect(q.settlingCount()).toBe(1);

    expect(q.release('p')).toBe(true);
    expect(q.outstandingFor('c1')).toBe(0);
    expect(q.settlingCount()).toBe(0);
    expect(q.release('p')).toBe(false);       // idempotent
  });

  test('releasing a parent that has not settled is a caller error', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'p' }));
    expect(() => q.release('p')).toThrow(QueueInvariantError);
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 17 — foreground reservation and tail displacement                 */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 17 — foreground reservation and tail displacement', () => {
  const fillBackground = (q: BrokerQueue, n: number): void => {
    for (let i = 0; i < n; i++) {
      admitOk(q, req({ parentId: `b${i}`, connectionId: `bgconn${i}`, serviceClass: 'background' }));
    }
  };

  test('at the global cap, a foreground admission displaces the background TAIL', () => {
    const q = makeQueue({ globalCap: 4, foregroundReservation: 2, perConnectionCap: 3 });
    fillBackground(q, 4);
    expect(q.queuedIds('background')).toEqual(['b0', 'b1', 'b2', 'b3']);

    const outcome = q.admit(req({ parentId: 'fg', connectionId: 'fgconn', serviceClass: 'foreground' }));
    expect(outcome.admitted).toBe(true);
    if (outcome.admitted) {
      // The tail, b3 — not the head, and not an arbitrary victim.
      expect(outcome.displaced.map((d) => d.parentId)).toEqual(['b3']);
      expect(outcome.displaced[0]!.reason).toBe('queue_full');
    }
    expect(q.queuedIds('background')).toEqual(['b0', 'b1', 'b2']);
    expect(q.queuedIds('foreground')).toEqual(['fg']);
    expect(q.occupancy()).toBe(4);            // still exactly at the cap, never above it
  });

  test('NEGATIVE CONTROL (§9.1 item 17, verbatim): with the reservation disabled, the same admission is refused', () => {
    const q = makeQueue({ globalCap: 4, foregroundReservation: 0, perConnectionCap: 3 });
    fillBackground(q, 4);

    const outcome = q.admit(req({ parentId: 'fg', connectionId: 'fgconn', serviceClass: 'foreground' }));
    expect(outcome.admitted).toBe(false);
    if (!outcome.admitted) expect(outcome.cause).toBe('global_cap');
    expect(q.queuedIds('background')).toEqual(['b0', 'b1', 'b2', 'b3']);   // nothing displaced
  });

  test('a background admission at the cap never displaces — the reservation is foreground-only', () => {
    const q = makeQueue({ globalCap: 4, foregroundReservation: 2, perConnectionCap: 3 });
    fillBackground(q, 4);

    const outcome = q.admit(req({ parentId: 'bgx', connectionId: 'bgconn9', serviceClass: 'background' }));
    expect(outcome.admitted).toBe(false);
    expect(q.queuedIds('background')).toEqual(['b0', 'b1', 'b2', 'b3']);
  });

  test('the reservation BOUNDS displacement — foreground cannot displace without limit', () => {
    // Two displacements are within the reservation of 2; the third is refused, so foreground
    // cannot starve background outright. Fails an implementation with an unlimited preemption
    // right, which the first test alone would accept.
    const q = makeQueue({ globalCap: 4, foregroundReservation: 2, perConnectionCap: 3 });
    fillBackground(q, 4);

    expect(q.admit(req({ parentId: 'f1', connectionId: 'fc1', serviceClass: 'foreground' })).admitted).toBe(true);
    expect(q.admit(req({ parentId: 'f2', connectionId: 'fc2', serviceClass: 'foreground' })).admitted).toBe(true);

    const third = q.admit(req({ parentId: 'f3', connectionId: 'fc3', serviceClass: 'foreground' }));
    expect(third.admitted).toBe(false);
    if (!third.admitted) expect(third.cause).toBe('global_cap');
    expect(q.queuedIds('background')).toEqual(['b0', 'b1']);   // exactly two taken
  });

  test('a DISPATCHING background parent is not displaceable — DD-20', () => {
    // Only queued parents can be displaced; native work cannot be un-dispatched. With the one
    // background parent in flight and the cap full, the foreground admission must be refused
    // rather than displacing something that is already inside the worker.
    const q = makeQueue({ globalCap: 2, foregroundReservation: 2, perConnectionCap: 1 });
    admitOk(q, req({ parentId: 'b0', connectionId: 'bc0', serviceClass: 'background' }));
    admitOk(q, req({ parentId: 'b1', connectionId: 'bc1', serviceClass: 'background' }));

    q.selectNext(0);                             // b0 now dispatching
    q.chunkSucceeded('b0', vecs(0));             // b0 completes -> settling, depth freed
    q.release('b0');
    admitOk(q, req({ parentId: 'b2', connectionId: 'bc2', serviceClass: 'background' }));
    q.selectNext(0);                             // b1 now dispatching; b2 queued

    // Displace the only queued background parent (b2), then try again with none queued.
    const first = q.admit(req({ parentId: 'f1', connectionId: 'fc1', serviceClass: 'foreground' }));
    expect(first.admitted).toBe(true);
    if (first.admitted) expect(first.displaced.map((d) => d.parentId)).toEqual(['b2']);

    const second = q.admit(req({ parentId: 'f2', connectionId: 'fc2', serviceClass: 'foreground' }));
    expect(second.admitted).toBe(false);          // b1 is in flight and cannot be taken
    if (!second.admitted) expect(second.cause).toBe('global_cap');
    expect(q.inFlight()?.parentId).toBe('b1');
  });

  test('a displaced parent\u2019s accumulated chunks are discarded (DD-18)', () => {
    const q = makeQueue({ globalCap: 2, foregroundReservation: 2, perConnectionCap: 1, chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'bg', connectionId: 'bc', serviceClass: 'background', itemCount: 4 }));
    q.selectNext(0);
    expect(q.chunkSucceeded('bg', vecs(0, 1)).kind).toBe('more');   // half done, requeued

    admitOk(q, req({ parentId: 'filler', connectionId: 'fillc', serviceClass: 'background' }));
    const outcome = q.admit(req({ parentId: 'fg', connectionId: 'fc', serviceClass: 'foreground' }));
    expect(outcome.admitted).toBe(true);
    if (outcome.admitted) expect(outcome.displaced.map((d) => d.parentId)).toEqual(['filler']);

    // Now displace the half-complete parent itself and confirm nothing partial survives.
    q.chunkFailed('bg', 'worker_failed');
    expect(q.chunkSucceeded('bg', vecs(2, 3)).kind).toBe('stale');
  });
});

/* ------------------------------------------------------------------------- */
/* DD-18 and connection failure                                                */
/* ------------------------------------------------------------------------- */

describe('CP-063 DD-18 / §4.6 — all-or-none, and connection failure', () => {
  test('a failed chunk discards every vector accumulated for that parent', () => {
    const q = makeQueue({ chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'p', itemCount: 6 }));

    q.selectNext(0);
    expect(q.chunkSucceeded('p', vecs(0, 1)).kind).toBe('more');
    q.selectNext(0);

    const settled = q.chunkFailed('p', 'worker_failed');
    expect(settled?.reason).toBe('worker_failed');
    expect(q.occupancy()).toBe(0);              // text released immediately
    expect(q.inFlight()).toBeNull();

    // Nothing partial can be produced afterwards.
    expect(q.chunkSucceeded('p', vecs(2, 3)).kind).toBe('stale');
  });

  test('CONFUSABLE NEGATIVE: an unfailed multi-chunk parent still completes with every vector', () => {
    const q = makeQueue({ chunkItemsFor: () => 2 });
    admitOk(q, req({ parentId: 'p', itemCount: 4 }));
    q.selectNext(0);
    q.chunkSucceeded('p', vecs(0, 1));
    q.selectNext(0);
    const out = q.chunkSucceeded('p', vecs(2, 3));
    expect(out.kind).toBe('complete');
    if (out.kind === 'complete') expect(tagsOf(out.vectors)).toEqual([0, 1, 2, 3]);
  });

  test('connection failure settles that connection\u2019s parents and leaves others untouched', () => {
    const q = makeQueue({ globalCap: 8, perConnectionCap: 3 });
    admitOk(q, req({ parentId: 'a1', connectionId: 'gone' }));
    admitOk(q, req({ parentId: 'a2', connectionId: 'gone', serviceClass: 'background' }));
    admitOk(q, req({ parentId: 'b1', connectionId: 'stays' }));
    q.selectNext(0);                              // a1 in flight

    const settled = q.failConnection('gone');
    expect(settled.map((s) => s.parentId).sort()).toEqual(['a1', 'a2']);
    expect(q.outstandingFor('gone')).toBe(2);     // settled, awaiting release
    expect(q.occupancy()).toBe(1);                // only b1 still holds text
    expect(q.inFlight()).toBeNull();

    // The in-flight parent's late result is discarded rather than misapplied.
    expect(q.chunkSucceeded('a1', vecs(0)).kind).toBe('stale');
    expect(q.selectNext(0).dispatch?.parentId).toBe('b1');
  });

  test('admitting a duplicate parentId is a caller error', () => {
    const q = makeQueue();
    admitOk(q, req({ parentId: 'dup' }));
    expect(() => q.admit(req({ parentId: 'dup' }))).toThrow(QueueInvariantError);
  });
});

/* ------------------------------------------------------------------------- */
/* B5 (b) — the SAME two caps, at the LANDED §5.2 values                       */
/* ------------------------------------------------------------------------- */

/**
 * ## Why these arms exist when the two above already prove the caps refuse
 *
 * They prove the **mechanisms**, at a test configuration (`globalCap: 4/16`,
 * `perConnectionCap: 3`). §5.2 says *"capacity numbers are Stage-B outputs"*, and what B5 owes
 * is the **numbers** — that the values production actually runs with behave as specified. Before
 * this block, the only assertions naming the landed constants were the ordering relations at
 * *"the provisional §5.2 cap relationships hold"* (`1 ≤ perConnectionCap < globalCap`,
 * `0 < reservation ≤ globalCap`). Those are satisfied by 32/8 and equally by 4/3: **no arm
 * anywhere admitted 32 requests and watched the 33rd refuse.**
 *
 * ## This is the production configuration, not a reconstruction of it
 *
 * {@link landedQueue} passes exactly what `supervisor.ts` composes when a `SupervisorConfig`
 * overrides nothing (`supervisor.ts:519-523`: `config.globalCap ?? QUEUE_GLOBAL_DEPTH_CAP`, and
 * so on for the reservation, the per-connection cap and the anti-starvation run). So the queue
 * under test here is the one a real supervisor builds — the seam is the *config*, and the config
 * is the default.
 *
 * ## What is deliberately NOT re-established here
 *
 * **Chunking at 32 is already asserted through the real chain** and this block does not rebuild
 * it: `embedding-broker-producer-census.test.ts:531-547` drives the real façade → client →
 * supervisor → worker and asserts one wire frame becomes **exactly four worker dispatches** for
 * a 128-item batch, with a positive control at the boundary (128 is not partitioned by the
 * façade, so the split cannot be an artefact of a façade that splits everything). A second
 * four-dispatch arm would be a mechanism with no need behind it.
 *
 * A caution worth carrying, because it nearly produced that duplicate: the four-dispatch figure
 * also appears as *prose* in `embedding-broker-lifecycle-process.test.ts:1351-1352`, in a
 * describe whose actual assertion is `dispatches.length === 2` (its fixture fails chunk 1, so it
 * never observes four). Reading the comment as the assertion would have concluded the claim was
 * established in a file where it is not — and reading only that file would have concluded it was
 * missing everywhere. The sweep across every broker file for the assertion itself is what
 * settled it.
 */
describe('CP-063 B5 (b) / §5.2 — the landed depth and per-connection caps each refuse', () => {
  const landedQueue = (): BrokerQueue => new BrokerQueue({
    globalCap: QUEUE_GLOBAL_DEPTH_CAP,
    foregroundReservation: QUEUE_FOREGROUND_RESERVATION,
    perConnectionCap: QUEUE_PER_CONNECTION_CAP,
    foregroundRunBeforeBackground: QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
    chunkItemsFor,
  });

  test('the landed §5.2 VALUES are pinned — a cap arm alone proves the mechanism, not the number', () => {
    // **This arm exists because mutation proved the three below insufficient on their own.**
    // They are written in terms of the constants, so they assert "the queue admits exactly the
    // cap and refuses the next" — true of 32/8, and equally true of 16/4. Mutating
    // `QUEUE_PER_CONNECTION_CAP` from 8 to 4 left the whole file green while the arm's own
    // title still said "(8)". B5's obligation is the NUMBERS (§5.2: *"capacity numbers are
    // Stage-B outputs"*), so the numbers are pinned here, once, deliberately.
    //
    // Pinned as plain values, NOT as relations to each other. The reservation's doc comment
    // calls it *"a quarter of the depth"*; the per-connection cap's does not, and it is 8 for
    // an unrelated reason (§5's `1 ≤ perConnectionCap < globalCap`, with one connection per
    // plugin process). Writing `PER_CONNECTION === GLOBAL / 4` would manufacture a derivation
    // the source does not claim, out of a coincidence of two 8s.
    expect(QUEUE_GLOBAL_DEPTH_CAP).toBe(32);
    expect(QUEUE_PER_CONNECTION_CAP).toBe(8);
    expect(QUEUE_FOREGROUND_RESERVATION).toBe(8);
    expect(QUEUE_CHUNK_ITEMS).toBe(32);
    expect(QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND).toBe(8);
  });

  test('the LANDED global depth cap (32) admits exactly 32 and refuses the 33rd', () => {
    const q = landedQueue();

    // One request per connection, so the per-connection cap (8) is four times away from
    // binding: only the global cap can be what refuses at the end.
    for (let i = 0; i < QUEUE_GLOBAL_DEPTH_CAP - 1; i += 1) {
      admitOk(q, req({ parentId: `g${i}`, connectionId: `c${i}`, serviceClass: 'background' }));
    }
    expect(q.occupancy()).toBe(QUEUE_GLOBAL_DEPTH_CAP - 1);

    // CONTROL ONE UNDER, at the boundary: the admission that FILLS the queue succeeds. Without
    // it, the refusal below is equally consistent with a queue that refuses this request shape
    // always, and the arm would establish nothing about the cap.
    const atCap = q.admit(req({ parentId: 'g31', connectionId: 'c31', serviceClass: 'background' }));
    expect(atCap.admitted).toBe(true);
    expect(q.occupancy()).toBe(QUEUE_GLOBAL_DEPTH_CAP);

    // The limit, hit exactly once.
    const refused = q.admit(req({ parentId: 'over', connectionId: 'c99', serviceClass: 'background' }));
    expect(refused.admitted).toBe(false);
    if (!refused.admitted) {
      expect(refused.reason).toBe('queue_full');
      expect(refused.cause).toBe('global_cap');
    }

    // §5 chose depth-x-size over a byte ledger, so THIS number is the memory bound. Stated as
    // the product it stands for, because the number alone does not carry it: 32 parents each
    // holding at most §4.6's request frame.
    expect(QUEUE_GLOBAL_DEPTH_CAP * REQUEST_FRAME_MAX_BYTES).toBe(67_108_864);
  });

  test('the landed reservation means BACKGROUND may fill all 32 — the cap is reactive', () => {
    // The discriminating negative for the arm above, and it is not decorative: a reservation
    // enforced *proactively* would refuse the 25th background request (32 - 8), not the 33rd.
    // The arm above would still pass under that implementation only if it never got past 24 —
    // it does, and this states why that is correct rather than lucky.
    const q = landedQueue();
    for (let i = 0; i < QUEUE_GLOBAL_DEPTH_CAP; i += 1) {
      admitOk(q, req({ parentId: `b${i}`, connectionId: `c${i}`, serviceClass: 'background' }));
    }
    expect(q.occupancy()).toBe(QUEUE_GLOBAL_DEPTH_CAP);
    expect(QUEUE_FOREGROUND_RESERVATION).toBeGreaterThan(0);
  });

  test('the LANDED per-connection cap (8) admits exactly 8 and refuses the 9th', () => {
    const q = landedQueue();

    // Global cap 32 against one client sending 8: only the per-connection cap can refuse.
    for (let i = 0; i < QUEUE_PER_CONNECTION_CAP - 1; i += 1) {
      admitOk(q, req({ parentId: `p${i}`, connectionId: 'busy' }));
    }
    // CONTROL ONE UNDER: the admission that reaches the cap succeeds.
    const atCap = q.admit(req({ parentId: 'p7', connectionId: 'busy' }));
    expect(atCap.admitted).toBe(true);
    expect(q.outstandingFor('busy')).toBe(QUEUE_PER_CONNECTION_CAP);
    expect(q.occupancy()).toBeLessThan(QUEUE_GLOBAL_DEPTH_CAP);   // global nowhere near binding

    const refused = q.admit(req({ parentId: 'over', connectionId: 'busy' }));
    expect(refused.admitted).toBe(false);
    if (!refused.admitted) {
      expect(refused.reason).toBe('queue_full');
      expect(refused.cause).toBe('per_connection_cap');
    }

    // CONFUSABLE NEGATIVE at the landed values: a different connection is admitted at that
    // same moment. Fails an implementation whose "per-connection" cap is really a global one.
    expect(q.admit(req({ parentId: 'other', connectionId: 'idle' })).admitted).toBe(true);
  });
});
