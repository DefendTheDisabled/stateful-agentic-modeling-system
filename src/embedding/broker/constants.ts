/**
 * CP-063 Stage A — broker-private constants.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 4).
 * Frozen by: CP-063 §4.8a, §4.10, §5.2, §7.2a, DD-20.
 *
 * ## COMPLETE at step 7 — the four jobs §7.2a gives this module
 *
 *   1. The numeric process value backing the broker-private `terminal_guard` exit class
 *      (§4.8a) — landed at step 4.
 *   2. §5.2's provisional queue quantities, which `queue.ts` consumes.
 *   3. Read-only imports of the landed `EMBEDDING_QUERY_TIMEOUT_MS`,
 *      `EMBEDDING_DOCUMENT_TIMEOUT_MS`, `EMBEDDING_MAX_BATCH_SIZE` and
 *      `EMBEDDING_STALL_UNAVAILABLE_MS`, §4.7's affine batch-timeout formula reproduced
 *      because the provider's helper is private, and the derived conservative bound
 *      `max(query, scalar document, batchTimeout(max batch)) + stall`.
 *   4. The pure startup validator requiring the provisional supervisor custody deadline to
 *      be ≥ that bound, and refusing an inverted pair (§9.1 item 15).
 *
 * **Every number below marked PROVISIONAL is a Stage-A placeholder, not a measurement.**
 * §5.2 is explicit that the capacity quantities are Stage-B (B5) outputs; Stage A proves the
 * mechanisms fire, Stage B replaces the values. Each one records what it bounds and what
 * evidence would replace it, so a later reader can tell an unmeasured placeholder from a
 * derived value — the failure CP-062's `EMBEDDING_INIT_UNAVAILABLE_MS` note guards against.
 *
 * **The imports of `../../constants.js` are read-only and this module sets nothing there.**
 * §9.1 item 15 requires the CP-062 values to be *read*, not modified; `src/constants.ts` is
 * outside the Stage-A modification set (§7.2a).
 *
 * **Root-barrel omission is deliberate** (§7.2a): `src/index.ts` re-exports `./types.js` and
 * `./constants.js`, so broker values placed there would become public API of the SAMS
 * package. Keeping them here does **not** seal package subpaths — `package.json` declares no
 * `exports` map, `files` list, or `.npmignore` — so "broker-private" means internal contract
 * and organisation at Stage A, not enforced inaccessibility. Phase D must add a package
 * boundary or narrow the claim.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { BINDING_COSTS, bindingCostFor } from '../binding-cost.js';
import { embeddingRootOverride } from './runtime-root.js';

import {
  EMBEDDING_QUERY_TIMEOUT_MS,
  EMBEDDING_DOCUMENT_TIMEOUT_MS,
  EMBEDDING_MAX_BATCH_SIZE,
  EMBEDDING_STALL_UNAVAILABLE_MS,
} from '../../constants.js';
// TYPE-ONLY, and that is the whole reason it is admissible here. A value import of
// `protocol.js` would drag `node:crypto`, `framing.js` and `execution-profile.js` into the
// closure of every module reaching this file — the trade this file refuses twice above for
// `MAX_BUDGET_MS` and `formatProfileBinding`. A type erases at emit, so the runtime closure
// `embedding-broker-worker-quiescence` scans is unchanged.
import type { RequestKind, ServiceClass } from './protocol.js';

/* ------------------------------------------------------------------------- */
/* The model-cache root — one derivation, two sides of the wire               */
/* ------------------------------------------------------------------------- */

/**
 * Resolve the host's canonical model root, using the in-process provider's legacy formula.
 *
 * This is a deliberate mirror, including the `||` (not `??`), so an empty `XDG_CACHE_HOME`
 * falls through on both sides. CP-stm-097 A passes the resulting actual root explicitly to
 * the worker's loader AND digest reader. The worker must not call this derivation against
 * its child XDG_CACHE_HOME, which already contains sams/models.
 *
 * ## Why it lives HERE rather than in `worker.ts`, where it was written
 *
 * CP-063 Phase D pass 2 needs this value on the **client** side: `AutoStartConfig.cacheRoot`
 * is what an electing client hands the supervisor it spawns (`launch.ts:337` sets the child's
 * `XDG_CACHE_HOME` from it), so the production composition in `production.ts` must derive it.
 * `worker.ts` is a `FORBIDDEN_SOURCES` member for the item-21 client population — in **both**
 * closure modes, load-time and full — because it reaches CP-062's realm guard and health
 * carrier. Importing it from the client path would fail
 * `embedding-broker-supervisor-purity.test.ts`, and a *dynamic* import would fail the same
 * arm's full-closure half. So the choice was to move the derivation or to write a third copy
 * of a formula whose own comment says divergence produces a misattributed parity failure.
 *
 * `constants.ts` is the home that costs nothing: `worker.ts` already imports this module, and
 * this module is already in the client's closure through `client.ts`. The move therefore adds
 * **no** edge to either population. `worker.ts` retains a compatibility re-export; the
 * client-process fixture now takes its root explicitly rather than deriving it again.
 *
 * `node:os`/`node:path` are the only new specifiers, and both are builtins that every purity
 * predicate in this codebase skips explicitly.
 */
export function resolveModelsRoot(): string {
  const supplied = embeddingRootOverride('SAMS_MODELS_ROOT');
  if (supplied) return supplied;
  const cacheBase = process.env.XDG_CACHE_HOME
    || (process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
      : join(homedir(), '.cache'));
  return join(cacheBase, 'sams', 'models');
}

/** Private worker argv; cacheRoot is a model root, not an XDG cache base (CP-stm-097 A). */
export const WORKER_MODELS_ROOT_FLAG = '--models-root';

/**
 * The process exit code carrying the broker-private **`terminal_guard`** exit class.
 *
 * §4.8a: when the realm guard reports terminal after a null or all-null provider result, the
 * worker emits no `ok` and no ordinary-null response, stops admission, and exits nonzero
 * under this class. The supervisor maps that exit — and every outstanding request — to
 * `worker_failed`, verifies death, and applies §4.10.
 *
 * **The class is the contract; the number is incidental** (§4.8a). It is pinned here so the
 * supervisor and the tests agree on one value, and it is recorded in the Stage-A evidence
 * alongside the protocol bytes. 70 is chosen to sit clear of 0/1 (ordinary success and
 * ordinary failure) so a terminal exit is never confused with a generic crash.
 *
 * PROVISIONAL, like every Stage-A constant here.
 */
export const EXIT_TERMINAL_GUARD = 70;

/** Ordinary, deliberate worker shutdown — distinct from {@link EXIT_TERMINAL_GUARD} so the
 *  supervisor can tell a clean stop from a terminal-realm stop (§4.11.5's exit classes). */
export const EXIT_WORKER_CLEAN = 0;

/**
 * The exit code a **monitor** passes to `TerminateJobObject` when force-terminating a hung
 * supervisor's whole tree (§4.11.2, §4.11.3 step 2).
 *
 * **The value is an attribution device, not a status.** §4.11.2 records that A0's decisive
 * measurement was the terminated process exiting with *"exit code 42 — the exact code the
 * monitor passed"*, and that this *"is a causal link rather than a coincidence, and it is what
 * makes this a monitor mechanism rather than an observation."* A distinctive code is therefore
 * what lets an observer tell "the monitor killed this tree" from "the tree died on its own",
 * which is precisely the confusion a repair arm must not fall into.
 *
 * Distinct from {@link EXIT_TERMINAL_GUARD} (70) and {@link EXIT_WORKER_CLEAN} (0), and clear
 * of 1, so no ordinary crash or clean stop can be mistaken for a monitor termination.
 *
 * PROVISIONAL, like every Stage-A constant here.
 */
export const TREE_TERMINATION_EXIT_CODE = 71;

/**
 * A **protocol or framing violation** on the worker boundary — including a first frame that
 * is not the §4.11.1a release `go`.
 *
 * ## This class exists because conflating it with `terminal_guard` makes row 16 vacuous
 *
 * Before this constant, `worker.ts` exited {@link EXIT_TERMINAL_GUARD} on *three* unrelated
 * paths: the realm guard reporting terminal, a framing-fatal frame, and any unexpected
 * startup throw. That is not a tidiness complaint. §4.10 routes `terminal_guard` to the
 * **WebGPU device-loss** row — the supervisor maps outstanding requests to `worker_failed`,
 * verifies death, and then applies the §4.11.6 GPU posture, which *blocks automatic
 * replacement*. So an ordinary malformed frame would have been indistinguishable from a lost
 * GPU context and could have blocked the posture on a healthy machine.
 *
 * It also destroys the evidence value of §13.3 row 16's arm. That arm must establish
 * *"terminal → `terminal_guard`"* — but if three paths share one exit code, an assertion that
 * the worker exited 70 is satisfied by a worker that never consulted the guard at all. It is
 * an assertion whose passing is not evidence of the property it names, and no amount of green
 * would reveal it. Splitting the classes is what makes the arm able to fail.
 *
 * PROVISIONAL, like every Stage-A constant here; the class is the contract, the number is
 * incidental (§4.8a).
 */
export const EXIT_WORKER_PROTOCOL = 72;

/**
 * An unexpected fatal during worker startup or teardown — a provider that would not
 * construct, an unsupported platform, an unreadable dependency manifest.
 *
 * Distinct from {@link EXIT_WORKER_PROTOCOL} because a peer that spoke the protocol wrongly
 * and a worker that could not start are different facts to a supervisor deciding whether a
 * replacement is worth attempting, and distinct from {@link EXIT_TERMINAL_GUARD} for the
 * posture reason recorded above.
 *
 * PROVISIONAL.
 */
export const EXIT_WORKER_FATAL = 73;

/**
 * The worker's command line did not carry exactly one usable profile binding (§3.5.1, B1).
 *
 * Stage A's worker took **no** arguments and constructed `NomicEmbeddingProvider('cpu')`
 * unconditionally, so "which binding is this worker?" had one answer by construction. B1
 * makes the binding *selected*, and a selection that can be requested can be requested
 * wrongly: an absent `--profile`, a malformed value, an unknown flag, a repeated flag, or a
 * pair absent from `PROFILE_BINDINGS`.
 *
 * **A distinct class, for the reason {@link EXIT_WORKER_PROTOCOL} records one screen up.**
 * Folding these into {@link EXIT_WORKER_FATAL} would make an arm asserting *"a worker given
 * no profile refuses rather than defaulting"* satisfiable by a worker that accepted the
 * command line and then failed to load a model — which is the ordinary outcome on a host
 * with no staged closure, and therefore the confusable case. The whole point of the refusal
 * is that it happens *instead of* a default construction, and only a class that ORT failure
 * cannot also produce can establish that.
 *
 * It is **not** {@link EXIT_WORKER_PROTOCOL} either: nothing has been framed yet. The command
 * line is read before stdin is ever consulted, so a bad one is not a peer speaking the
 * protocol wrongly — it is a launch this build will not serve.
 *
 * PROVISIONAL, like every Stage-A/B constant here; the class is the contract, the number is
 * incidental (§4.8a).
 */
export const EXIT_WORKER_BAD_PROFILE = 76;

/**
 * The supervisor's own ordinary exit — §4.9's idle shutdown, with its records written.
 *
 * **Deliberately the same number as {@link EXIT_WORKER_CLEAN}, and that is not an oversight.**
 * Both mean "this process finished on purpose", and to every observer that matters — the
 * shell, `child.exited`, `spawnCustodiedSupervisor`'s rollback — a clean stop is a clean stop.
 * What distinguishes a supervisor's clean exit from a worker's is not the code but the
 * `supervisor-exit` record §4.11.5 requires it to leave behind, which is the artefact the
 * *next* election actually reads. Inventing a distinct number would imply a distinction no
 * consumer makes while adding one more value to keep aligned.
 */
export const EXIT_SUPERVISOR_CLEAN = 0;

/**
 * The supervisor refused to start: `R` failed verification, `R/token` was unusable, or the
 * endpoint would not bind (§4.2 item 1, §4.11.5, §9.1 item 9(c)).
 *
 * **This is a supervisor-side class and must not reuse a worker-side one.** §4.10 routes
 * `terminal_guard` (70) to the WebGPU device-loss row, which blocks automatic replacement;
 * a supervisor that could not verify its own runtime directory has said nothing about a GPU,
 * and a shared code would let the two be confused in exactly the direction §22.3(a) records
 * costing row 16 its falsifiability. Distinct from 72/73 for the same reason those are
 * distinct from each other: a refusal to start and a protocol violation are different facts
 * to whoever reads the exit.
 *
 * Note what this exit is *not*: it is not a failure the supervisor records itself. §4.11.5
 * makes `generationsOpened` the write-ahead that renders a supervisor which died during
 * startup visible to the next election as `opened > closed` — so a refusing supervisor
 * writes **no** `supervisor-exit` marker, and its failure is counted by the next elector
 * rather than self-reported. Writing a marker here would classify it as a clean exit and
 * erase precisely the signal the write-ahead exists to preserve.
 *
 * PROVISIONAL, like every Stage-A constant here; the class is the contract, the number is
 * incidental (§4.8a).
 */
export const EXIT_SUPERVISOR_START_REFUSED = 74;

/**
 * An unexpected fatal in the supervisor entrypoint — a malformed command line, an adapter
 * that would not load, an unhandled throw during composition.
 *
 * Distinct from {@link EXIT_SUPERVISOR_START_REFUSED} because a *refusal* is the enforce-or-
 * refuse path working correctly on a host whose state is wrong, while a *fatal* is this code
 * being wrong. Collapsing them would make an implementation defect present as an environment
 * problem, which is the direction that wastes a diagnosis.
 *
 * PROVISIONAL.
 */
export const EXIT_SUPERVISOR_FATAL = 75;

/* ------------------------------------------------------------------------- */
/* The batch timeout — MEASURED per profile at Stage B (B5), no longer affine  */
/* ------------------------------------------------------------------------- */

/**
 * The measured per-item cost of one profile binding, and where the number came from.
 *
 * ## Why this table replaced §4.7's affine formula
 *
 * Stage A reproduced the incumbent's `min(2000 + 500 × ceil(N / 16), 8000)` because parity
 * with the live provider was the property that mattered and no measurement existed. B4 then
 * caught the reproduction failing in production terms: the formula grows about **31 ms/item**
 * while real text cost about **200 ms/item**, so an N=40 background batch exhausted its
 * 3,500 ms and returned all-null `timeout` (evidence §B4 deviation 2 / B4-follow-on deviation
 * 8). That is not a parity defect — the incumbent has the same formula and the same exposure
 * — it is the formula being **wrong about the machine**, and B5 is where §5.2 says the real
 * numbers arrive: *"Stage A uses stated provisional values and proves the mechanisms fire;
 * Stage B replaces the values with measured ones."*
 *
 * ## What was measured
 *
 * Run `b5-cpu-20260904-070724`, `tests/integration/embedding-broker-capacity.test.ts` through
 * the real `worker.ts` on CPU/q8: 4 text lengths × 4 batch sizes × 3 repeats, 2,028 vectors.
 * Median per-item cost at **2,048 characters** — §4.5's per-item ceiling, so the worst input
 * this bound must survive — was 246.6 ms at N=1, 274.2 at N=8, 283.2 at N=32 and **298.9 at
 * N=128**. The pinned value is the maximum across N, rounded up.
 *
 * **Length dominates, not batch size**, which is the table's substantive finding: at 64
 * characters the same measurement reads 7–8 ms/item. A bound keyed to N alone — which is
 * exactly what the affine formula is — cannot express that, and that is why it was an order
 * of magnitude out at the top of the range and generous at the bottom.
 *
 * **The estimator is a median, and it had to be.** One of the three repeats was contaminated
 * by ambient host load: it read 2,009 ms for a single 2,048-character item against 246.6 and
 * 245.0 in the other two. A mean would have pinned that cell at 833 ms. The raw per-repeat
 * values are retained in the artefact so the contamination is visible rather than smoothed.
 *
 * ## Absence refuses; it never defaults
 *
 * A binding with no row here makes {@link batchTimeoutMs} throw. A default — the incumbent's
 * affine value, or a neighbouring binding's number — would be a fabricated measurement wearing
 * a constant's clothes, and it would fail in the one direction that matters: fp16 on a GPU is
 * *faster*, so a CPU-derived bound would look safe while silently asserting a cost nobody
 * measured. That is now measured rather than predicted — see the `webgpu/fp16` row.
 *
 * ## The `webgpu/fp16` row — B1's GPU measurement
 *
 * Run `b1gpu-20260905-013744`, the same method as the CPU row through the real `worker.ts` on
 * WebGPU/fp16: 4 text lengths × 4 batch sizes × 3 repeats, medians. At **2,048 characters** —
 * §4.5's per-item ceiling — the median per-item cost was **38.00 ms at N=1**, 25.38 at N=8,
 * 24.78 at N=32 and 25.34 at N=128. The pinned value is the maximum across N, as on CPU.
 *
 * **The scalar corner dominates on GPU, and that inverts the CPU shape.** On CPU the cost rose
 * with N (246.6 → 298.9); here it *falls* after N=1, because a GPU dispatch has a fixed
 * per-call cost that a batch amortizes. Taking the max across N therefore pins the N=1 corner
 * rather than the N=128 one. Keeping "max across N" identical to the CPU row is deliberate: it
 * is the same estimator, so the two numbers stay comparable rather than each being derived its
 * own way.
 *
 * **Length still dominates batch size**, as on CPU: at 64 characters the same measurement reads
 * 1.70–23.00 ms/item against 24.78–38.00 at 2,048. The affine formula keyed to N alone could
 * express neither machine.
 *
 * At 38 against CPU's 300 this binding is ~8× cheaper per item, which is why inheriting the CPU
 * number would not have been merely imprecise — it would have asserted an 8× overstatement as a
 * measurement.
 */
export interface ProfileBatchCost {
  /** Median per-item milliseconds at §4.5's 2,048-character ceiling, rounded up. */
  readonly perItemMs: number;
  /** The run that produced it. A constant without this is indistinguishable from a guess. */
  readonly provenance: string;
  /** CP-stm-108: {@link BindingCost.queryWaitFloorMs}; absent = the formula alone. */
  readonly queryWaitFloorMs?: number;
}

/**
 * Keyed by `<executionProvider>/<dtype>` — the same label `formatProfileBinding` renders.
 *
 * A plain string key rather than an import of `execution-profile.ts`: `constants.ts` is
 * imported by `worker.ts`, whose runtime closure `embedding-broker-worker-quiescence` pins,
 * and a value import for a two-field lookup would enlarge that population. The label
 * agreement is asserted by an arm instead.
 */
export const PROFILE_BATCH_COST: ReadonlyMap<string, ProfileBatchCost> = new Map(
  BINDING_COSTS.map(cost => [cost.binding, { perItemMs: cost.perItemMs, provenance: cost.provenance,
    ...(cost.queryWaitFloorMs !== undefined ? { queryWaitFloorMs: cost.queryWaitFloorMs } : {}) }]));

/** The fixed part: dispatch, framing and queueing, plus the incumbent's scalar floor. The
 *  measurement puts per-request overhead near 18 ms (N=1 at 64 chars costs 24.7 ms against a
 *  ~7 ms marginal item), so this is dominated by the floor rather than by measured overhead. */
export const BATCH_TIMEOUT_BASE_MS = 2_000;

/**
 * How much headroom the budget carries over the measured median.
 *
 * 1.5× because the measurement's own spread demands it: the contaminated repeat above ran
 * 1.08× the median at N=128 and 8× at N=1, so the bound must absorb ordinary host contention
 * without absorbing a genuine stall — that is what §4.10's custody deadline is for, not this.
 */
export const BATCH_TIMEOUT_MARGIN = 1.5;

/**
 * §4.5's hard ceiling on `remainingBudgetMs` — the **sender's** half of the bound
 * `protocol.ts`'s {@link MAX_BUDGET_MS} enforces on receipt.
 *
 * ## Two literals, one bound, pinned by an arm rather than by an import
 *
 * The wire bound's home is `protocol.ts` (§4.5 is the wire contract); this file needs the
 * same number to clamp {@link batchTimeoutMs}. **Importing it would put `protocol.ts` —
 * `node:crypto`, `framing.ts`, `execution-profile.ts` and `node:fs` with it — inside the
 * import closure of every module that reaches this file**, including `worker.ts`, whose
 * closure `embedding-broker-worker-quiescence` scans, and `adapter-win32.ts`. That is the
 * same trade this file already made for `formatProfileBinding`: *"a value import for a
 * two-field lookup would enlarge that population. The label agreement is asserted by an arm
 * instead."* The equality `REMAINING_BUDGET_MAX_MS === MAX_BUDGET_MS` is asserted the same
 * way, in `embedding-broker-queue.test.ts`, so the two cannot drift and land green.
 *
 * ## Raised 60,000 → 120,000 at Stage B — see {@link MAX_BUDGET_MS} for the decision
 *
 * **The clamp is reachable but does not bind at any legal batch size.** At the top corner of
 * the input space — `MAX_BATCH_ITEMS` = 128 items each at the full 2,048 characters — the
 * measured median need is 38,257 ms and this formula yields **59,600 ms**, unchanged by the
 * raise. What changed is how far that sits from the wall: 400 ms under the old ceiling,
 * 60,400 ms under this one. In per-item terms the clamp begins to bind at ~615 ms/item rather
 * than ~302 — and B5's *worst observed repeat* implied **324 ms/item**, so under the old
 * ceiling a repeat of that run would already have clamped and silently dropped the 1.5×
 * margin.
 *
 * **The façade's 128-item partition is deliberately NOT the lever, and still is not.**
 * Partition size changes batch composition, and composition changes vectors (A1: scalar
 * versus batch differs 18/18 under CPU/q8), so shrinking it to fit a timeout would trade a
 * parity property for a tuning convenience. Raising the ceiling is the change that leaves
 * vectors alone.
 *
 * Coincidence worth naming so nobody later "derives" one from the other: this value equals
 * `EMBEDDING_STALL_UNAVAILABLE_MS` (120,000). They are unrelated quantities.
 */
export const REMAINING_BUDGET_MAX_MS = 120_000;

/**
 * The caller's timeout for a `document_batch` of `itemCount` items on `binding`.
 *
 * **Profile-dependent, and the binding is required rather than defaulted.** A defaulting
 * signature would let a GPU caller silently receive the CPU bound, which is the same silence
 * B1 removed from the worker's own profile selection: *"a supervisor whose posture gate had
 * just permitted a GPU worker started a CPU one, and nothing anywhere disagreed."*
 *
 * **This deliberately diverges from `write/embedding.ts:545–546` and makes no parity claim.**
 * The incumbent keeps its affine formula; aligning it is Phase-D work with this measurement
 * as the evidence, because `write/embedding.ts` is expressly outside §7.2b.
 *
 * @throws RangeError on a non-positive-integer count, or a binding with no measured entry.
 */
export function batchTimeoutMs(itemCount: number, binding: string): number {
  if (!Number.isInteger(itemCount) || itemCount < 1) {
    throw new RangeError('batchTimeoutMs requires a positive integer item count');
  }
  const cost = PROFILE_BATCH_COST.get(binding);
  if (cost === undefined) {
    // Absence is not zero and it is not the CPU value. See PROFILE_BATCH_COST.
    throw new RangeError(`no measured per-item cost for execution profile binding ${binding}`);
  }
  return Math.min(
    BATCH_TIMEOUT_BASE_MS + Math.ceil(cost.perItemMs * itemCount * BATCH_TIMEOUT_MARGIN),
    REMAINING_BUDGET_MAX_MS,
  );
}

/** The binding every landed Stage-A/B path runs. Named once so the call sites that are
 *  CPU-only by construction say so rather than repeating a string literal. */
export const CPU_Q8_BINDING = 'cpu/q8';

/* ------------------------------------------------------------------------- */
/* B5 (b) remedy — the head-of-line allowance and the class-dependent budgets  */
/* ------------------------------------------------------------------------- */

/**
 * PROVISIONAL (§5.2). Maximum items dispatched to the worker in one chunk.
 *
 * A 128-item batch becomes 4 dispatches, so foreground work waits at most one chunk rather
 * than one full batch. **See {@link chunkItemsFor} for the scope decision and the CP tension
 * it resolves.**
 *
 * **Declared here rather than with the rest of §5.2's quantities**, because
 * {@link LARGEST_CLIENT_WIRE_BUDGET_MS} is evaluated at module load and reaches this value
 * through {@link chunkWorstMs}; declared below it would be in that expression's temporal dead
 * zone and every import of this module would throw.
 */
export const QUEUE_CHUNK_ITEMS = 32;

/**
 * The worst-case duration of **one dispatched chunk** on `binding` — the quantity a request
 * can be stuck behind and cannot preempt.
 *
 * ## The measurement this exists to answer
 *
 * B5 (b), run `b5-fg-20260904-093200`, measured foreground probes against a background flood
 * through the real chain. Queue **depth** did not block foreground: 32 parents at
 * {@link QUEUE_GLOBAL_DEPTH_CAP} of cheap text served every probe (query median 116.6 ms).
 * One landed chunk of **long** text defeated every scalar budget: behind a
 * {@link QUEUE_CHUNK_ITEMS} × 2,048-character chunk measured at **9,062 ms**, a 200 ms query
 * was served 0/4, a 2,000 ms document 0/4 and a 2,450 ms `document_batch(1)` 2/4 — every
 * latency pinned to its own budget, so those nulls were §4.5 pre-dispatch expiries rather
 * than inference.
 *
 * ## Why the allowance and not a smaller chunk
 *
 * The obvious lever is {@link QUEUE_CHUNK_ITEMS}, and it is **refused**: the chunk is the
 * batch the model sees, composition changes vectors (A1: scalar versus batch differs 18/18 on
 * CPU/q8), and parity with the incumbent's composition is load-bearing. So the budget moves
 * to the measurement instead of the measurement to the budget.
 *
 * ## The 1.5× margin IS applied, and the first attempt without it was measured wrong
 *
 * An earlier revision of this function omitted {@link BATCH_TIMEOUT_MARGIN} on the reasoning
 * that it *"covers a caller's own work"* while this term covers someone else's chunk, and that
 * `perItemMs` — the round-up of the worst per-item median across N (298.9 → 300) — was already
 * conservative enough. **That reasoning was wrong and the measurement is what says so.**
 *
 * At 9,600 ms, run `b5-fg-remedy-20260904-104813` put three of four foreground `query` probes
 * at `timeout`, each pinned to its own 9,800 ms budget, while `document` and
 * `document_batch(1)` probes in the same triples were **served at 10,591–11,436 ms**. The
 * head-of-line wait is therefore ~10.6–11.4 s where the allowance claimed 9.6 s.
 *
 * **The gap is structural, not host noise, and B5-cpu named it in advance.** Its deviation 4
 * records that 9,062 ms was measured *"at the WORKER boundary, not through the supervisor's
 * queue… it therefore excludes queueing and the 32-item chunk dispatch overhead that a real
 * `document_batch` incurs."* Head-of-line is a **supervisor-boundary** quantity: it contains
 * the chunk's inference *plus* frame encode, the IPC hop, decode, and the response path for
 * ~64 KB of text and ~98 KB of vectors. A per-item round-up covers per-item rounding; it
 * cannot cover per-chunk overhead.
 *
 * {@link BATCH_TIMEOUT_MARGIN} is the constant that already exists for exactly this — its own
 * note says the bound *"must absorb ordinary host contention without absorbing a genuine
 * stall"* — so the allowance uses it rather than inventing a second fudge factor. 300 × 32 ×
 * 1.5 = **14,400 ms**, against a worst *served* observation of 11,436 ms: 2,964 ms of headroom.
 *
 * **What would reverse it:** a supervisor-boundary measurement of the chunk unit. That is the
 * honest instrument here and it does not exist yet; this margin is the conservative stand-in
 * for it, and it is stated as a stand-in rather than as a measurement.
 *
 * @throws RangeError for a binding with no measured entry — absence refuses; see
 *   {@link PROFILE_BATCH_COST}.
 */
export function chunkWorstMs(binding: string): number {
  const cost = PROFILE_BATCH_COST.get(binding);
  if (cost === undefined) {
    throw new RangeError(`no measured per-item cost for execution profile binding ${binding}`);
  }
  return Math.ceil(cost.perItemMs * chunkItemsFor(binding, 'background') * BATCH_TIMEOUT_MARGIN);
}

/** §4.7's three caller rules, before any class-dependent term. Scalars are the incumbent's
 *  exactly (Rev 24's defect was collapsing them into the batch formula). */
function baseBudgetMs(kind: RequestKind, itemCount: number, binding: string): number {
  if (kind === 'query') return EMBEDDING_QUERY_TIMEOUT_MS;
  if (kind === 'document') return EMBEDDING_DOCUMENT_TIMEOUT_MS;
  return batchTimeoutMs(itemCount, binding);
}

/**
 * The budget a **`foreground`** request carries: its own work plus one chunk it may be stuck
 * behind. Both the client's own wait and the supervisor's `expiresAt` derive from it, so a
 * foreground request queued behind an in-flight chunk is **served after it, not expired**.
 *
 * ```
 * foregroundBudgetMs(kind, n, binding) = min(base(kind, n, binding) + chunkWorstMs(binding), cap)
 * ```
 *
 * Landed CPU/q8 values: query **14,600**, document **16,400**, `document_batch(1)` **16,850**,
 * `document_batch(128)` **74,000**. The cap is {@link REMAINING_BUDGET_MAX_MS}; it does not
 * bind at any legal batch size on this binding (74,000 < 120,000).
 *
 * **What this reproduces, and it is not a regression.** On the CPU fallback the incumbent runs
 * one in-process ORT session, so a caller there waits behind whatever inference is already
 * running — the same head-of-line latency, unbudgeted and unnamed. §4.7 already records the
 * companion consequence in the other direction (*"a 200 ms query cannot survive a cold
 * start"*). On a GPU binding one chunk is sub-second and this term is small; the CPU numbers
 * are what a fallback costs, stated rather than hidden behind a null.
 *
 * **Scope, stated because the term is exactly one chunk.** It covers the *worker* head-of-line
 * quantity §5.1 names. It does **not** cover queueing behind foreground peers, nor the one
 * background chunk §5's anti-starvation rule may insert after
 * {@link QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND} consecutive foreground dispatches. A
 * foreground request that meets both waits longer than this budget and expires — correctly,
 * because at that point it *is* stale.
 *
 * @throws RangeError for a binding with no measured entry.
 */
export function foregroundBudgetMs(
  kind: RequestKind,
  itemCount: number,
  binding: string,
): number {
  const formula = baseBudgetMs(kind, itemCount, binding) + chunkWorstMs(binding);
  // CP-stm-108 (ISC 16072): a binding may raise, never lower, its query wait; both the client's wait and the
  // supervisor's `expiresAt` derive from this number, so stale work is still dropped at the raised bound.
  const floor = kind === 'query' ? PROFILE_BATCH_COST.get(binding)?.queryWaitFloorMs : undefined;
  return Math.min(floor === undefined ? formula : Math.max(formula, floor), REMAINING_BUDGET_MAX_MS);
}

/**
 * The budget a **`background`** request carries: its own compute, with **no queueing
 * allowance**. CP-stm-106 U6 adds a 15 s batch floor for compute spikes under load;
 * scalar and foreground budgets retain their existing formulas.
 *
 * ## The finding
 *
 * B5 (b) ran two 128 × 2,048-character background parents on one worker. Each needs ~38,257 ms
 * of inference; chunked at {@link QUEUE_CHUNK_ITEMS} they interleave, so the pair needs ~72.5 s
 * of wall clock. Both returned **zero** vectors at 59,621 ms — their own
 * `batchTimeoutMs(128)` budget of 59,600 ms, spent on *each other's* queueing.
 *
 * ## The remedy: this number is a COMPUTE budget, and only compute is charged to it
 *
 * B5 kept `remainingBudgetMs` unchanged in value and changed its meaning: the supervisor
 * holds a background parent in the queue without consuming it (`queue.ts`'s class-dependent
 * expiry), and charges only the parent's own dispatch time against it. §4.5's pre-dispatch
 * staleness drop applies to the **foreground class only** — foreground staleness is what
 * expiry protects, and background work is never stale.
 *
 * **Why not the foreground shape (`base + one chunk`).** A foreground request can be stuck
 * behind exactly one in-flight chunk, which is a bounded quantity. A background parent can be
 * behind arbitrarily many peers' chunks — up to `QUEUE_GLOBAL_DEPTH_CAP − 1` parents, each of
 * which may hold four chunks — so no additive allowance derived from the cost table is both
 * correct and useful. Not charging queueing is the only remedy that scales with occupancy.
 *
 * **What the caller waits, and why it is a different number.** See
 * {@link BACKGROUND_CLIENT_WAIT_MS}: a *compute* budget cannot also serve as the caller's
 * wall-clock wait, because the caller cannot see when its parent was dispatched.
 *
 * @throws RangeError for a binding with no measured entry.
 */
export function backgroundBudgetMs(
  kind: RequestKind,
  itemCount: number,
  binding: string,
): number {
  const base = baseBudgetMs(kind, itemCount, binding);
  // CP-stm-106 U6: comparison/refresh batches tolerate load spikes without changing
  // foreground query/write deadlines, batch composition or fail-closed retry semantics.
  return kind === 'document_batch' ? Math.max(15_000, base) : base;
}

/**
 * The largest `remainingBudgetMs` **this implementation** can put on the wire, over every
 * kind, class and legal item count on every measured binding.
 *
 * `foreground` dominates background scalars because it adds a positive term. Background
 * `document_batch` has a separate 15 s floor that can exceed foreground on a fast binding,
 * so both classes' batch budgets are included at {@link EMBEDDING_MAX_BATCH_SIZE}, where
 * their monotone formulas reach the largest legal item-count budget.
 *
 * ## Now a maximum over EVERY measured binding — B1
 *
 * The prior revision evaluated CPU/q8 explicitly and recorded why, together with the condition
 * that retires that choice: *"When B1's GPU arm adds `webgpu/fp16` this must become the maximum
 * over every measured binding — a supervisor does not know which profile its worker will run
 * until READY, so the bound has to cover the slowest."* B1 measured that binding, so this is
 * that change.
 *
 * **The value does not move, and that is a result rather than a reason to skip the change.**
 * WebGPU/fp16's `document_batch(128)` foreground budget is 11,120 ms against CPU/q8's 74,000,
 * so CPU/q8 still dominates and {@link CONSERVATIVE_CLASSIFICATION_BOUND_MS} stays 194,000. What
 * changes is that the bound is now *derived from the table* rather than from one binding chosen
 * when the table had one row: a future binding slower than CPU/q8 raises this automatically,
 * where the old expression would have silently kept covering only CPU.
 *
 * Iterating {@link PROFILE_BATCH_COST} rather than a hand-written list is what makes "every
 * measured binding" true by construction — a row added without touching this line is still
 * covered, and a binding with no row cannot reach here at all because it has no cost to
 * evaluate.
 *
 * Distinct from {@link REMAINING_BUDGET_MAX_MS}, which is what *any* peer may assert. This is
 * what we assert.
 */
export const LARGEST_CLIENT_WIRE_BUDGET_MS = Math.max(
  ...[...PROFILE_BATCH_COST.keys()].flatMap((binding) => [
    foregroundBudgetMs('query', 1, binding),
    foregroundBudgetMs('document', 1, binding),
    foregroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, binding),
    backgroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, binding),
  ]),
);

/* ------------------------------------------------------------------------- */
/* The derived conservative classification bound (§4.10, §9.1 item 15, DD-20)  */
/* ------------------------------------------------------------------------- */

/**
 * The conservative instant at which **any** runnable request kind can classify
 * `ownership_stall`: {@link LARGEST_CLIENT_WIRE_BUDGET_MS} + stall.
 *
 * **It is derived here, not transcribed** — if a later revision changes any input, this
 * recomputes and the validator moves with it, whereas a transcribed number would silently go
 * stale. B5 is exactly that revision, and it is why the derivation was built this way.
 *
 * ## The value moved at Stage B, and the movement is the point
 *
 * At the Stage-A values this read `max(200, 2000, 6000) + 120000 = 126,000 ms`, the figure
 * §9.1 item 15 and §13.3 state. B5's measured batch bound took it to 179,600, and B5 (b)'s
 * foreground allowance takes it to **194,000**:
 *
 * ```
 * 126,000  Stage A          max(200, 2000, 6000)             + 120,000
 * 179,600  B5 (batch cost)  max(200, 2000, 59,600)           + 120,000
 * 194,000  B5 (b) remedy    max(14,600, 16,400, 74,000)      + 120,000
 * ```
 *
 * The B5 (b) row was briefly 189,200, from a head-of-line allowance without
 * {@link BATCH_TIMEOUT_MARGIN}. Measurement rejected that allowance (see {@link chunkWorstMs}),
 * and this bound moved with it — which is the derivation working as intended rather than a
 * second revision of the same decision.
 *
 * **Raising {@link REMAINING_BUDGET_MAX_MS} to 120,000 did NOT move it, and that check is
 * worth keeping stated rather than assumed.** The clamp was never binding at a legal batch
 * size, so `batchTimeoutMs(128, cpu/q8)` is 59,600 either side of that change; what moved this
 * bound is the head-of-line allowance, not the ceiling.
 *
 * **The margin over the wire ceiling, and why it is the same relationship.** A peer may put up
 * to {@link REMAINING_BUDGET_MAX_MS} = 120,000 ms on the wire, and `supervisor.ts` turns that
 * into `receivedAt + remainingBudgetMs`. **194,000 > 120,000**, so the custody deadline still
 * exceeds the largest deadline any peer can assert. Because this bound is
 * {@link LARGEST_CLIENT_WIRE_BUDGET_MS} + {@link EMBEDDING_STALL_UNAVAILABLE_MS} and the stall
 * term equals the ceiling exactly, **the margin is always our own largest budget**: it was
 * 119,600 at Stage A, 59,600 after B5, and **74,000** now. That identity is the invariant to
 * re-check if §4.5's ceiling moves again — it is what makes the bound derived rather than
 * transcribed.
 *
 * **That increase is the correct direction and the reason this term exists.** The custody
 * deadline must sit above it or, as {@link validateCustodyDeadlineMs} records, it *"would let
 * the supervisor terminate a worker that is still inside a legitimately slow dispatch, turning
 * DD-20's custody guarantee into a spurious-kill generator."* A 128 × 2,048-character batch on
 * CPU/q8 genuinely takes ~38 s of native inference; under the old 126,000 ms bound that work
 * was safe only because the *client* had already given up on it at 6,000 ms.
 *
 * **A maximum over every measured binding as of B1** — the table now has two entries, which is
 * the second case §15.0 required before the mechanism was warranted. A supervisor does not know
 * which profile its worker will run until READY, so the bound has to cover the slowest.
 * {@link LARGEST_CLIENT_WIRE_BUDGET_MS} iterates {@link PROFILE_BATCH_COST} to get that.
 *
 * **B1 did not move this number, and the check is worth stating rather than assuming.**
 * WebGPU/fp16 is ~8× cheaper per item than CPU/q8 (38 against 300), so its largest wire budget
 * is 11,120 ms against CPU/q8's 74,000; the maximum is unchanged and this bound stays 194,000.
 * §4.10 requires the value be *re-derived* rather than copied whenever a profile-cost row
 * changes, and that is what happened here — the derivation was re-evaluated over the enlarged
 * table and returned the same number, which is a different thing from leaving it alone.
 *
 * `EMBEDDING_INIT_UNAVAILABLE_MS` is deliberately **absent** from the maximum: §4.10 and
 * CP-062 §6.15 make it a *notification* deadline that never cancels the operation it
 * observes, so it creates no custody floor. Including it would inflate the bound to 30
 * minutes and make the custody deadline useless.
 */
export const CONSERVATIVE_CLASSIFICATION_BOUND_MS =
  LARGEST_CLIENT_WIRE_BUDGET_MS + EMBEDDING_STALL_UNAVAILABLE_MS;

/* ------------------------------------------------------------------------- */
/* §5.2 provisional quantities — Stage-B (B5) outputs, placeholders here       */
/* ------------------------------------------------------------------------- */

/**
 * PROVISIONAL. Global queue depth — the count of admitted, unsettled parent requests.
 *
 * **This single number is the memory bound.** §5 chooses `global depth × maximum request
 * size` over a byte-accounting ledger deliberately, so the bound must be stated as a number
 * rather than left implicit: at 32 parents × §4.6's 2,097,152-byte request cap the worst case
 * is **67,108,864 bytes (64 MiB)** of queued request text, reached only if every queued
 * request is a full 128 × 2,048-character batch. Ordinary traffic is overwhelmingly scalar.
 *
 * Replaced by B5. **If B5 finds 64 MiB unacceptable, the lever is this depth, not a new
 * ledger** — reintroducing byte accounting would reverse a design decision §5 already made.
 */
export const QUEUE_GLOBAL_DEPTH_CAP = 32;

/**
 * PROVISIONAL. Slots within {@link QUEUE_GLOBAL_DEPTH_CAP} reserved for `foreground`.
 *
 * §5: a global cap alone lets a background bulk drain fill the queue and refuse a user's
 * search *before the selection rule ever engages*. The reservation is enforced reactively —
 * background may fill the queue, and a foreground admission that would otherwise be refused
 * displaces the **tail** of the background deque (§9.1 item 17). Whether it ever binds is a
 * B5 question; §5 requires the mechanism regardless, because without it the foreground
 * invariant is unenforceable.
 *
 * A quarter of the depth. Must satisfy `0 ≤ reservation ≤ globalCap`; **0 disables
 * displacement**, which is exactly item 17's negative control.
 */
export const QUEUE_FOREGROUND_RESERVATION = 8;

/**
 * PROVISIONAL. Maximum unsettled parents for any one connection.
 *
 * §5 requires `1 ≤ perConnectionCap < globalCap` — a per-connection cap equal to the global
 * cap enforces nothing. A plugin process holds at most one connection, so this is also the
 * per-client bound. All chunks of a chunked batch charge to the same parent, so chunking
 * cannot multiply a client's occupancy.
 */
export const QUEUE_PER_CONNECTION_CAP = 8;

/* {@link QUEUE_CHUNK_ITEMS} belongs to this §5.2 group and is **declared above**, with the
 * B5 (b) budgets. The move is load-bearing, not stylistic: {@link LARGEST_CLIENT_WIRE_BUDGET_MS}
 * is evaluated at module load and reaches it through {@link chunkWorstMs}, so a declaration
 * here would be in its temporal dead zone and throw on import. */

/**
 * PROVISIONAL. Consecutive `foreground` dispatches after which one `background` chunk is
 * taken instead. §5: "That single exception is the entire anti-starvation rule."
 */
export const QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND = 8;

/**
 * The chunk size for a request of the given class.
 *
 * **DECISION, and it resolves a tension inside §5 rather than choosing freely.** §5's
 * preemption bullet says *"A large **background** batch is split into bounded chunks before
 * native entry"*, while §5.1's invariant table states the obligation generally — *"No
 * head-of-line blocking on **a long batch** → Chunk the batch before native entry; re-select
 * after each dispatch."* An implementer reading either alone builds a different queue.
 *
 * **Both classes are chunked here**, because the general form satisfies the narrow one and
 * the converse is false: a 128-item *foreground* batch would otherwise block a foreground
 * 200 ms query behind one long dispatch, which is precisely the invariant §5.1 names. The
 * cost is per-dispatch overhead on foreground batches, which is small against ~5.8 ms/item.
 *
 * **What would reverse it:** B5 measuring the per-dispatch overhead as material for
 * foreground batches, with no observed foreground query stuck behind one. **Queued for
 * Rev 35: §5 and §5.1 should say the same thing.**
 */
export function chunkItemsFor(serviceClass: 'foreground' | 'background'): number;
export function chunkItemsFor(binding: string, serviceClass: 'foreground' | 'background'): number;
export function chunkItemsFor(bindingOrClass: string, serviceClass?: 'foreground' | 'background'): number {
  if (serviceClass === undefined) return QUEUE_CHUNK_ITEMS; // existing nomic callers, unchanged
  const cost = bindingCostFor(bindingOrClass);
  if (!cost) throw new RangeError('no chunk size for execution binding');
  return cost.unitItems;
}

/** PROVISIONAL (§4.9). Supervisor idle timeout before it exits and releases the model. */
export const SUPERVISOR_IDLE_SHUTDOWN_MS = 300_000;

/** PROVISIONAL (§4.3). How long a losing client waits for a starting supervisor to accept
 *  before spending its one connect-and-start retry (§4.7). */
export const STARTING_SUPERVISOR_WAIT_MS = 10_000;

/**
 * PROVISIONAL (§4.10, DD-20, §9.1 item 15). The supervisor's worker custody deadline.
 *
 * **Set exactly at {@link CONSERVATIVE_CLASSIFICATION_BOUND_MS}, deliberately.** The
 * validator requires `≥`, so equality is the tightest admissible value and it makes the
 * relationship between the two visible rather than hidden behind an arbitrary margin. It
 * also means the validator's boundary is exercised by the real value, and the test asserts
 * both sides of it (bound − 1 must reject, bound must accept).
 */
export const SUPERVISOR_CUSTODY_DEADLINE_MS = CONSERVATIVE_CLASSIFICATION_BOUND_MS;

/**
 * How long a **`background`** caller waits locally before giving up. **A liveness bound, not a
 * staleness bound — and that is the whole distinction.**
 *
 * ## Why this cannot be the wire budget
 *
 * `client.ts` uses one number for two jobs: it goes on the wire as `remainingBudgetMs` *and*
 * it arms the caller's own timer. {@link backgroundBudgetMs} makes the wire number a **compute**
 * budget, so the two jobs separate: the supervisor charges only dispatch time against it,
 * while the caller's wall clock also contains queueing the caller cannot see. Leaving the
 * local timer at the compute budget would make the supervisor's change unobservable — B5 (b)
 * measured exactly that, two background parents completing at ~63 s and ~72 s against a
 * 59,600 ms client timer, so the caller abandoned work that was still running correctly.
 *
 * ## Why this value
 *
 * A background request is never stale (§5's class definition: work drained from a pending
 * queue, with no caller waiting on a turn), so the only thing its timer must bound is the peer
 * being **gone or wedged** — and {@link SUPERVISOR_CUSTODY_DEADLINE_MS} is precisely the
 * instant by which §4.10 requires a non-progressing worker to have been classified and killed,
 * after which the connection settles this request by another route. Waiting less abandons
 * legitimate work; waiting more waits on nothing.
 *
 * ## What it does NOT bound, stated because it is a real residual
 *
 * It does not bound **queue** wait. A parent sitting behind a deep queue of full batches can
 * exceed this and return null with its work still in flight — the pre-existing behaviour,
 * unchanged: the caller gets all-null, the drain retries, and §4.7's no-cancel rule discards
 * the late result because the `requestId` is retired. What changed is the ordinary case: a few
 * concurrent parents now complete instead of all expiring together.
 */
export const BACKGROUND_CLIENT_WAIT_MS = SUPERVISOR_CUSTODY_DEADLINE_MS;

/**
 * The supervisor-local instant past which an admitted parent must not be dispatched —
 * §4.5's receiver-clock conversion, **class-dependent since B5 (b)**.
 *
 * ```
 * foreground  receivedAt + remainingBudgetMs
 * background  receivedAt + max(remainingBudgetMs, BACKGROUND_CLIENT_WAIT_MS)
 * ```
 *
 * ## Why the two classes differ here rather than in the queue's expiry rule
 *
 * The obvious implementation of *"background budgets start at dispatch"* is to skip the
 * background deque in the pre-dispatch drop. That is **wrong, and measurably so**: §4.7's
 * suspend obligation — *"an outstanding request across a suspend expires… a request issued
 * before a multi-hour suspend would appear to have aged only milliseconds and would be
 * dispatched to a worker whose caller left long ago"* — is enforced by exactly that drop. A
 * class with no deadline at all would survive a suspend and be dispatched for a caller three
 * hours gone, and `embedding-broker-lifecycle.test.ts`'s suspend arms are the proof obligation
 * that would have silently lost its background half.
 *
 * So every parent keeps a finite deadline and the *rule* is unchanged. What changes is the
 * **quantity** a background parent arrives with: not its budget — which B5 (b) showed is a
 * compute figure that queueing must not consume — but how long its caller will actually wait,
 * {@link BACKGROUND_CLIENT_WAIT_MS}. Its budget still binds, against dispatch time, in
 * `queue.ts`.
 *
 * **`Math.max` rather than the constant alone.** §4.5 lets a peer assert up to
 * {@link REMAINING_BUDGET_MAX_MS}, and a retention bound below a legally-asserted budget would
 * silently truncate it. Today the constant dominates (194,000 > 120,000) and an arm asserts
 * that; the `max` is what keeps the relation correct if either moves.
 *
 * **Defined here, not inline in `supervisor.ts`.** A test that restated this rule would pass
 * on any implementation of it — the `state-model:700` failure class. One definition, called by
 * the supervisor and pinned by an arm, is what makes the assertion able to fail.
 */
export function admissionDeadlineMs(
  serviceClass: ServiceClass,
  receivedAt: number,
  remainingBudgetMs: number,
): number {
  const holdMs = serviceClass === 'background'
    ? Math.max(remainingBudgetMs, BACKGROUND_CLIENT_WAIT_MS)
    : remainingBudgetMs;
  return receivedAt + holdMs;
}

/* ------------------------------------------------------------------------- */
/* Death verification (§4.2, §4.11.1a, §4.11.3, DD-10)                        */
/* ------------------------------------------------------------------------- */

/**
 * PROVISIONAL (§4.11.1a). How long a terminate waits for the tree's live-process list to
 * reach zero before reporting `termination_unverified`.
 *
 * ## What §4.11.1a requires, and why that fixes the value rather than leaving it to taste
 *
 * §4.11.1a states the obligation without a number — *"terminate the tree and **verify every
 * descendant dead**"*, and step 10 *"kills the child by its process handle, **verifies it
 * dead**"*. So the requirement is a **verdict**, and the bound exists only to stop waiting
 * forever. That makes the two failure directions wildly asymmetric:
 *
 * - **Too short** is the expensive one. §4.10 and §4.11.3 make an unverified death mean *no
 *   replacement*: the supervisor publishes `worker_death_unverified`, health leaves `ready`,
 *   and the account has no embedding until §4.11.3's monitor repairs the tree from outside.
 *   A bound that expires while the kernel is still tearing the tree down manufactures that
 *   outcome for a tree that **did** die.
 * - **Too long** costs latency on a path that is already in failure, and — for the DD-10
 *   repair actor — holds the election lease for that long. §4.11.3 requires precisely that
 *   waiting: *"never collapse uncertainty into death or elect beside a possibly-live tree."*
 *   Blocking while the answer is unknown is the specified behaviour, not a cost to minimise.
 *
 * ## Why 60,000
 *
 * It is the only figure this program has established for this quantity. The B2
 * preregistration's B-19 fixes the tree-death deadline at **60 s** and treats a tree not
 * fully dead within it as an execution failure rather than a measurement outcome. Production
 * has no independent measurement, and choosing a *smaller* number would make production
 * report unverified inside a window the program's own death instrument calls verified —
 * which is the defect this constant was introduced to remove, merely at a different scale.
 *
 * The population being terminated is the reason the old ≈1 s was not merely arbitrary but
 * wrong: a worker holding an ORT session and a WebGPU device is exactly the process whose
 * teardown includes driver-side release, which is the thing B2 exists to measure.
 *
 * **What would change it.** A B2/B5 distribution of real tree-death times. If those are
 * tight, this comes down and the worst-case lease hold shortens with it; the value moves on
 * measurement, never on the convenience of a faster test — a test passes its own bound.
 */
export const TREE_DEATH_VERIFICATION_MS = 60_000;

/**
 * PROVISIONAL (§4.2). Interval between live-process-list readings while waiting for
 * {@link TREE_DEATH_VERIFICATION_MS}.
 *
 * Set to B-19's **25 ms**, which is the poll the preregistration fixes for the *other* half
 * of §4.2's death-verification obligation — that obligation is one requirement realized by
 * two instruments, *"(a) job-membership emptiness … and (b) the per-PID poll at 25 ms"*, so
 * one number governing both is the same discipline `WORKER_REPLACEMENT_BOUND` applies to its
 * two enforcers. It replaces a bare `20` that sat, uncited, inside the same expression as the
 * bare `50` iteration count. Granularity only: it cannot change a verdict, only when a
 * verdict is observed.
 */
export const TREE_DEATH_VERIFICATION_POLL_MS = 25;

/**
 * PROVISIONAL (§4.10, DD-10). How long a client must observe an UNBROKEN `draining` on one
 * generation before that generation counts as **stuck** rather than inside its window.
 *
 * ## Derived from the longest LEGITIMATE `draining`, not chosen for convenience
 *
 * §4.10 is explicit that *"the custody-deadline `draining` state is a window, not a permanent
 * condition. It begins when that deadline fires and ends when worker-tree termination returns
 * with verified death."* So the bound must exceed every window a healthy supervisor can
 * legitimately sit in, or the DD-10 actor repairs supervisors that are working correctly:
 *
 *   - **Custody-deadline termination.** The supervisor terminates the worker tree and waits
 *     for verified death, bounded by {@link TREE_DEATH_VERIFICATION_MS}. That is the longest
 *     legitimate window, and it is the term this value is built from.
 *   - **Idle shutdown (§4.9).** Also announces `draining`, but ends with the process exiting —
 *     after which the endpoint vanishes and the peer stops answering health at all. It
 *     therefore leaves this path by a different door and cannot accumulate here.
 *
 * `SUPERVISOR_CUSTODY_DEADLINE_MS` is deliberately **not** a term. That deadline governs when
 * `draining` *begins*; a client cannot observe it, because it only ever sees `draining`
 * already in progress. Adding it would have made the bound ~4 minutes for no stated reason —
 * a number large enough to look safe while meaning nothing.
 *
 * The grace is margin for observation, not mechanism: a client polls at its own cadence and
 * its first sighting is necessarily later than the supervisor's transition, so the measured
 * elapsed time understates the true one. Erring long is the safe direction — a late repair
 * costs one more failed call, an early one kills a live tree mid-termination.
 *
 * **What would change it.** A measured distribution of real termination-to-verified-death
 * times (B2/B5). If those are tight, `TREE_DEATH_VERIFICATION_MS` comes down and this follows
 * it; the value moves on measurement, never because an arm wants to run faster. An arm that
 * needs a shorter bound injects one — see `TriageContext.stuckDrainingAfterMs`.
 */
export const STUCK_DRAINING_AFTER_MS = TREE_DEATH_VERIFICATION_MS + 15_000;

/** PROVISIONAL (§4.11.5). Windowed cross-generation failure bound: how many unclean
 *  generations within {@link CROSS_GENERATION_FAILURE_WINDOW_MS} stop clients electing. */
export const CROSS_GENERATION_FAILURE_THRESHOLD = 5;

/** PROVISIONAL (§4.11.5). The window over which {@link CROSS_GENERATION_FAILURE_THRESHOLD}
 *  is counted. Failure counting is windowed, never cumulative-forever. */
export const CROSS_GENERATION_FAILURE_WINDOW_MS = 600_000;

/** PROVISIONAL (§4.11.5). How long clients stay in the unavailable condition after the bound
 *  is exceeded, absent a user or operator clear. */
export const CROSS_GENERATION_FAILURE_COOLDOWN_MS = 300_000;

/** PINNED-PROVISIONAL (§4.4). Handshake deadline; crossing it closes generically with no
 *  request slot allocated. Freezes publicly at Phase D. */
export const HANDSHAKE_DEADLINE_MS = 5_000;

/** PINNED-PROVISIONAL (§4.4). Concurrent pre-handshake connections the supervisor accepts;
 *  the next one is refused with the typed `busy` frame and closed, without allocating a
 *  request slot. */
export const MAX_PRE_HANDSHAKE_CONNECTIONS = 16;

/**
 * How long the §4.4 capacity refusal will wait for its one frame to leave the socket before
 * it closes regardless.
 *
 * **Bounded well below {@link HANDSHAKE_DEADLINE_MS}, and that ordering is the point.** The
 * refusal allocates no connection record, so nothing else times this socket out; if it could
 * outlive a handshake deadline, a peer that accepts the connection and then stops reading
 * would hold a descriptor the cap was sized to protect. 1,000 ms is three orders of magnitude
 * above a local-pipe write of ~50 bytes and still a fifth of the deadline that governs every
 * connection the supervisor does track.
 *
 * It is deliberately **not** derived from `HANDSHAKE_DEADLINE_MS`: this bound is about a
 * write flushing, not about a peer completing a protocol, and tying them would move a
 * capacity backstop whenever the handshake budget moved.
 */
export const BUSY_REFUSAL_DRAIN_MS = 1_000;

/**
 * PROVISIONAL (Phase D, §7.2c). The debounce window for connection-driven writes of
 * `R/diagnostics`.
 *
 * ## The fact this exists to make observable
 *
 * Through Rev 50 the record was written only on **generation and availability** events
 * (`FLUSH_ON_SUPERVISOR` / `FLUSH_ON_WORKER` in `supervisor.ts`, plus start and teardown), so
 * a supervisor that admitted twenty clients over a quarter of an hour left a file byte-identical
 * to the one it wrote at `worker_ready`. Phase-D field reading 1 measured exactly that: the
 * record was unchanged across 13:06–13:20 **including across a served probe connection**, which
 * makes live concurrency — Phase D's observable 7, and the data source for the
 * {@link BACKGROUND_CLIENT_WAIT_MS} re-adjudication — unobservable from the one artefact that
 * survives the supervisor.
 *
 * ## Why a debounce rather than a write per event
 *
 * `DiagnosticsWriter` states the constraint the flush points were chosen under: *"a supervisor
 * answering a burst of `queue_full` must not fsync a file per refusal."* A connection is
 * cheaper than a request but not free — a plugin start-up can admit a client and drop it within
 * a few milliseconds, and sixteen peers can arrive inside one accept loop. Writing per event
 * would put an `atomicReplace` (write + fsync + rename) on the accept path.
 *
 * 250 ms is chosen against **what a reader of the file needs**, not against a measured write
 * cost: it is far below any interval at which a human or an evidence pass samples the record,
 * and far above the millisecond scale on which a burst of accepts arrives. Under the
 * leading-plus-trailing rule `supervisor.ts` composes, a burst of any size inside one window
 * costs exactly two writes.
 *
 * It is deliberately **not** derived from {@link BUSY_REFUSAL_DRAIN_MS} or
 * {@link HANDSHAKE_DEADLINE_MS}: this bound is about how stale a diagnostics reader may find
 * the record, and tying it to a protocol deadline would move an observability cadence whenever
 * a protocol budget moved.
 */
export const DIAGNOSTICS_COUNT_DEBOUNCE_MS = 250;

/**
 * PROVISIONAL (§4.10, "Repeated worker failure" — exact thresholds are a Stage-B output, B5).
 * §4.10's replacement bound: how many replacement attempts one supervisor makes before it
 * *"stops replacing, publishes the unavailable condition, and exits."*
 *
 * **One number, two enforcers, because §4.10's row names two different loops.** The row
 * bounds *"if a replacement fails to reach READY, **or** the worker dies again within a short
 * window."* Those are distinct failure populations and each needs its own counter:
 *
 * - `worker-host.ts` counts **terminations** — the crash loop, a worker that keeps dying
 *   *after* READY. That is the half `supervisor.ts` documents as living in the host.
 * - `supervisor.ts`'s `startReplacement` counts **start attempts within one replacement
 *   episode** — the loop where the replacement cannot come up at all.
 *
 * Sharing the value rather than declaring two is what keeps *"the bound"* a single fact that
 * §4.11.5's `failure_bound_reached` record can truthfully name. Pass 17 hoisted it here from
 * an inline literal in the host, which was the only statement of it when the supervisor
 * acquired the second counter (finding H-1).
 */
export const WORKER_REPLACEMENT_BOUND = 3;

/**
 * §4.10's GPU retry allowance: how many times a **GPU** worker's death may be replaced on the
 * GPU within {@link CROSS_GENERATION_FAILURE_WINDOW_MS} before the posture latches to CPU.
 *
 * The value is normative rather than provisional. §4.10: *"replace the dead worker and permit
 * **one GPU retry in the configured failure window**. A second device loss in that window
 * records blocked GPU posture and starts CPU/q8 instead."* It is named rather than written as
 * a bare `1` in the comparison because the bare form does not say **what** is counted — GPU
 * deaths, not replacement attempts — nor over what window, and those are the two things a
 * reader of that expression would otherwise have to reconstruct.
 *
 * It is **not** {@link WORKER_REPLACEMENT_BOUND} and does not replace it. That bound limits
 * how many replacement *attempts* one episode makes, on either provider; this one decides
 * which provider those attempts use. Both apply, and the total GPU exposure is the smaller.
 */
export const GPU_REPLACEMENT_RETRY_ALLOWANCE = 1;

/** CP-stm-106: bound repeated model loads without permanently disabling GPU. */
export const GPU_RECOVERY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
/** A new incident requires actual successful service, not elapsed idle time. */
export const GPU_RECOVERY_STABLE_MS = 900_000;
/** Uptime-derived boot epochs have sampling/clock noise, not exact equality. */
export const GPU_RECOVERY_BOOT_TOLERANCE_MS = 120_000;
export const GPU_RECOVERY_ATTENTION_AFTER = 4;
/** De-synchronise windows; keep refused drains from spinning. */
export const GPU_RECOVERY_PUMP_JITTER_MS = 5_000;
export const GPU_RECOVERY_PUMP_FLOOR_MS = 60_000;
/** At most current+one rotated log; stderr is never a retained transcript. */
export const GPU_INCIDENT_LOG_ROTATE_BYTES = 262_144;
export const GPU_INCIDENT_CLASSIFIER_CARRY_BYTES = 256;

/**
 * PROVISIONAL (§4.9, §4.11.5). How long a **retiring** supervisor waits for the election lease
 * on each attempt before it defers the retirement and goes back to serving.
 *
 * **Derived from {@link HANDSHAKE_DEADLINE_MS} rather than chosen**, and the derivation is the
 * argument for the value. §4.11.5 pins the longest an elector may hold the lease: *"The full
 * proof handshake can hold the lease for at most the pinned 5,000-ms handshake deadline;
 * changing that deadline changes the maximum lease hold."* So a wait of exactly that bound is
 * the smallest one under which an ordinary elector's hold cannot alone cause the retiring
 * supervisor to defer — and a longer one would only hold an idle supervisor's model
 * allocation open while it waits, which is the cost retirement exists to end.
 *
 * Failing to acquire is **not** an error, but since D1 it is no longer answered by leaving the
 * pair and exiting: exiting would close the endpoint unleased, which is the window the
 * lease-first ordering exists to remove. The supervisor records `retirement_deferred`, keeps
 * serving, and tries again — see {@link SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS} for the round it
 * belongs to. The next lock holder's unconditional pre-rotation clear still collects a stale
 * pair when one is left behind.
 */
export const SUPERVISOR_TEARDOWN_LOCK_WAIT_MS = HANDSHAKE_DEADLINE_MS;

/**
 * How many {@link SUPERVISOR_TEARDOWN_LOCK_WAIT_MS} attempts one retirement round makes before
 * the supervisor goes back to serving and tries again.
 *
 * **The retry exists because the failure branch changed meaning at Stage B.** The lease is now
 * acquired *before* the endpoint closes, so failing to acquire it can no longer be answered by
 * *"leave the pair and exit"* — exiting would close the endpoint unleased, which is the act
 * that creates the observable endpoint-down/pair-present window the ordering exists to remove.
 * The only safe answer is to keep serving, and a retry is what makes that terminate in the
 * ordinary case.
 *
 * **Three, and the derivation is the argument.** §4.11.5 pins the longest a single elector may
 * hold the lease at {@link HANDSHAKE_DEADLINE_MS}. One attempt therefore survives one elector;
 * three survives three back-to-back elections, which is already beyond the ordinary
 * one-election-per-cold-start population. A larger number does not buy a different *kind* of
 * safety — the outer round retries regardless — it only trades responsiveness for fewer
 * `retirement_deferred` records, and the record is the thing an operator would want to see.
 */
export const SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS = 3;

/**
 * CP-063 Phase D — the smallest idle window `--idle-shutdown-ms` will accept.
 *
 * **Derived, not chosen.** §4.9 states the accepted race in terms of this exact product:
 * *"because `waitForIdle()` precedes the three 5,000-ms acquisition attempts and idleness is
 * not rechecked after acquisition, a newly accepted request can still be retired up to 15,000
 * ms after idleness first became true."* A configured window **below** that product is
 * therefore degenerate by construction — the retirement it starts can outlive the window that
 * justified it, so a request accepted at t=0 could be retired before the window it renewed had
 * even elapsed once.
 *
 * Written as the product rather than as `15_000` because that is what §4.9's rule actually
 * says. Changing either input re-derives this floor instead of leaving an orphaned literal
 * asserting a relationship that no longer holds.
 */
export const SUPERVISOR_IDLE_SHUTDOWN_MIN_MS =
  SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS * SUPERVISOR_TEARDOWN_LOCK_WAIT_MS;

/**
 * CP-063 Phase D — the largest idle window `--idle-shutdown-ms` will accept: 2^31−1 ms
 * (≈24.8 days).
 *
 * **This bound retires a specific inversion, and that is why it exists rather than "no upper
 * bound".** {@link SUPERVISOR_IDLE_SHUTDOWN_MIN_MS}'s neighbour in `waitForIdle` is a
 * `setTimeout` whose delay is a fraction of the window. `setTimeout` stores its delay in a
 * signed 32-bit integer, so a delay past 2^31−1 does not wait longer — it **overflows and
 * fires immediately**. A user who configured a very long window would get the opposite of what
 * they asked for: a supervisor that polls in a tight loop rather than one that stays resident.
 *
 * An operator who genuinely wants "never retire" is served by a value inside this bound (24.8
 * days is longer than any plausible uninterrupted host uptime), so nothing legitimate is
 * refused by it.
 */
export const SUPERVISOR_IDLE_SHUTDOWN_MAX_MS = 2_147_483_647;

/* ------------------------------------------------------------------------- */
/* The pure startup validator (§9.1 item 15)                                  */
/* ------------------------------------------------------------------------- */

/** Why a custody deadline was refused. Content-free; never reaches a peer. */
export type CustodyDeadlineRejection =
  | 'not_a_positive_integer'
  | 'below_conservative_classification_bound';

export type CustodyDeadlineValidation =
  | { readonly ok: true; readonly deadlineMs: number; readonly boundMs: number }
  | { readonly ok: false; readonly rejection: CustodyDeadlineRejection; readonly deadlineMs: unknown; readonly boundMs: number };

/**
 * §9.1 item 15: before READY, accept only a provisional supervisor custody deadline
 * **≥ {@link CONSERVATIVE_CLASSIFICATION_BOUND_MS}**, and reject a synthetic value below it
 * **without editing or injecting a different CP-062 constant**.
 *
 * Pure: no clock, no I/O, no CP-062 state. It answers about the value it is given against
 * the bound derived from the landed constants, which is what makes it testable with a
 * synthetic value and what keeps §9.1 item 15's negative control honest — the control
 * changes the *deadline*, never the constants.
 *
 * A deadline shorter than the bound would let the supervisor terminate a worker that is
 * still inside a legitimately slow dispatch, turning DD-20's custody guarantee into a
 * spurious-kill generator.
 */
export function validateCustodyDeadlineMs(deadlineMs: unknown): CustodyDeadlineValidation {
  const boundMs = CONSERVATIVE_CLASSIFICATION_BOUND_MS;
  if (typeof deadlineMs !== 'number' || !Number.isInteger(deadlineMs) || deadlineMs <= 0) {
    return { ok: false, rejection: 'not_a_positive_integer', deadlineMs, boundMs };
  }
  if (deadlineMs < boundMs) {
    return { ok: false, rejection: 'below_conservative_classification_bound', deadlineMs, boundMs };
  }
  return { ok: true, deadlineMs, boundMs };
}

/* ------------------------------------------------------------------------- */
/* Worker stderr — freeze row 18's saturating, content-free count             */
/* ------------------------------------------------------------------------- */

/**
 * The value at which the host's worker-stderr byte counter **saturates**, after which the
 * only further fact recorded is `overflow`.
 *
 * ## This is a counter bound, not a buffer bound
 *
 * Nothing is retained at any volume: freeze row 18 is *"drain, discard, and count"*, and the
 * drain copies no chunk anywhere. So this number cannot bound memory — it bounds **meaning**.
 * Past some volume the exact byte count stops being a fact worth carrying and becomes a
 * high-cardinality number in a diagnostics file that §4.8 item 10 keeps deliberately small;
 * `overflow` is the fact that matters there, and it is one bit.
 *
 * ## Why 1 MiB, from what was measured
 *
 * B4's run of record measured the real worker writing **0 bytes** to stderr in every arm that
 * served content, and **63 bytes** on the one fatal arm. A0 measured `onnxruntime-node`
 * printing **136 bytes** on bare import — the largest routine native emission anyone has
 * observed on this boundary. 1 MiB is roughly four orders of magnitude above all of that, so
 * crossing it is not a busy worker; it is a worker behaving abnormally — a native crash
 * handler, a progress spinner, a log level that escaped {@link ownership}. That is the
 * condition the fact exists to report, and a threshold near the observed normal would report
 * ordinary operation instead.
 *
 * PROVISIONAL, like every constant here: measured against Stage-A/B observations, and the
 * fact it reports is the contract rather than the number.
 */
export const WORKER_STDERR_COUNT_CAP_BYTES = 1_048_576;

/* ------------------------------------------------------------------------- */
/* Fatal classes — §13.5.1's "no raw errors", made structural (Stage B)       */
/* ------------------------------------------------------------------------- */

/**
 * The closed vocabulary a broker process may write to its stderr when it dies of an
 * exception.
 *
 * ## The defect this exists to close, stated as B4 measured it
 *
 * `worker.ts` wrote `worker: fatal: ${String(e)}` and `supervisor-main.ts` the same shape.
 * B4's run of record caught it firing: `worker: fatal: Error: expected activeDevice cpu,
 * resolved null`. That *particular* message was content-free — SAMS's own device assertion —
 * and the scanner confirmed zero content hits in the file. **The mechanism was not.**
 * `String(e)` serialises whatever arrives, and §13.5.1 forbids application-level *output* of
 * raw errors, not merely their persistence. A tokenizer error quoting its input, an ORT
 * exception naming a model path, a `SyntaxError` echoing a JSON fragment: each would have
 * been emitted verbatim through the same line, and B4 explicitly could not establish what a
 * foreign dependency exception would carry, because the truncated-ONNX arm never reached
 * ORT's parser.
 *
 * ## Why a closed list rather than a sanitiser
 *
 * A sanitiser is an assertion whose passing is not evidence of the property it names: it can
 * only remove the shapes someone thought of, it fires on every message, and a green run looks
 * identical whether it caught everything or nothing. A closed list inverts that — the write
 * site interpolates a value drawn from **this array and nothing else**, so the emitted bytes
 * are bounded by construction and the only way to leak is to stop using {@link fatalLine}.
 * That is a source fact a static arm can assert and a mutation can falsify.
 *
 * ## Every member is producible, and each is proven by an arm
 *
 * A vocabulary with an unreachable member is dead text that reads like coverage. These five
 * are the classes the landed source can actually raise:
 *
 * - `bad_argument` — a command line this build will not serve (`supervisor-main.ts`, and
 *   `worker.ts`'s in-process binding guard).
 * - `import_failed` — the governed `write/embedding.js` import threw.
 * - `provider_construction_failed` — the provider would not construct, or its warmup
 *   inference threw. This is where a truncated or unreadable model closure lands, i.e. the
 *   condition B4's `I-fatal` arm drove.
 * - `device_mismatch` — §3.5.1's post-load assertion: the resolved `activeDevice` is not the
 *   requested one.
 * - `unknown` — anything unmarked. **The default, and deliberately the largest class.**
 *   Marking is opt-in at named throw sites; an exception from anywhere else — including every
 *   dependency — classifies here rather than being described.
 */
export const FATAL_CLASSES = [
  'bad_argument',
  'import_failed',
  'provider_construction_failed',
  'device_mismatch',
  'unknown',
] as const;

export type FatalClass = (typeof FATAL_CLASSES)[number];

/**
 * The marker key.
 *
 * **A module-local `Symbol`, not `Symbol.for` and not a string property.** A registered
 * symbol or a named property could be set by code that never imported this module, which
 * would make the class a claim about the value rather than about this source. It also cannot
 * collide with a dependency's own fields, and it is invisible to `JSON.stringify`,
 * `Object.keys` and every enumerating logger — so marking an error cannot itself widen what
 * some other sink prints.
 *
 * If two copies of this module were ever loaded, a mark made by one would not be read by the
 * other and the class would degrade to `unknown`. That is the safe direction: the failure
 * mode is a less informative class, never a leak.
 */
const FATAL_CLASS_KEY = Symbol('cp063.fatalClass');

/**
 * Attach a fatal class to an exception **without replacing it**, and return the same value.
 *
 * Marking in place rather than wrapping is deliberate. A wrapper would discard the original's
 * identity, message and stack — which are exactly what an in-process caller (every test that
 * drives `runWorker` directly) needs, and which no landed arm should lose to a privacy change
 * on a *stderr write*. The two concerns are kept apart: the object keeps everything, and
 * {@link fatalLine} emits nothing but the class.
 *
 * A frozen or sealed exception cannot be marked. That is caught and ignored: the class falls
 * back to `unknown`, which is again the safe direction, and a throw here would replace a
 * real diagnosis with an error about diagnosing.
 */
export function markFatal<T>(error: T, fatalClass: FatalClass): T {
  if (typeof error === 'object' && error !== null) {
    try {
      Object.defineProperty(error, FATAL_CLASS_KEY, {
        value: fatalClass,
        enumerable: false,
        writable: false,
        configurable: true,
      });
    } catch { /* frozen/sealed: stays `unknown`, which is the safe direction */ }
  }
  return error;
}

/**
 * The class of an exception, **validated against {@link FATAL_CLASSES}**.
 *
 * The membership test is not defensive tidiness. It is what makes the return type a promise
 * about the *bytes*: even if some value carrying this module's symbol arrived with an
 * arbitrary string on it, the only thing this can return is a member of the frozen list. So
 * a caller composing a line from this cannot emit unbounded text by any route.
 *
 * Reads the mark and nothing else — never `message`, never `stack`, never `String(error)`.
 * That is why a foreign exception whose message carries a path, a hex payload or a quoted
 * input classifies as `unknown` and contributes no bytes.
 */
export function fatalClassOf(error: unknown): FatalClass {
  if (typeof error === 'object' && error !== null) {
    const marked = (error as Record<symbol, unknown>)[FATAL_CLASS_KEY];
    if (typeof marked === 'string' && (FATAL_CLASSES as readonly string[]).includes(marked)) {
      return marked as FatalClass;
    }
  }
  return 'unknown';
}

/**
 * The exact bytes a broker process writes to stderr when it dies of an exception.
 *
 * **One composition site, exported, and that is the point rather than a convenience.** A
 * fixture that reproduced the format string would be testing a copy of the production
 * expression — an arm that passes whatever the production site does. Because `worker.ts` and
 * `supervisor-main.ts` both call *this*, a fixture driving this function exercises the same
 * bytes the real processes emit, and a static arm can assert both sites call it and contain
 * no `String(`, `.message` or `.stack`.
 *
 * The `worker: ` / `supervisor: ` prefixes are preserved deliberately: B4's scanner separates
 * application output from foreign native chatter by exactly these prefixes
 * (`APPLICATION_LINE`), and dropping them would move CP-063's own lines into the `foreign`
 * bucket that does not fail — retiring the very check this change exists to satisfy.
 */
export function fatalClassLine(who: 'worker' | 'supervisor', fatalClass: FatalClass): string {
  return `${who}: fatal: ${fatalClass}\n`;
}

/** {@link fatalClassLine} for a caught value, classified by {@link fatalClassOf}. */
export function fatalLine(who: 'worker' | 'supervisor', error: unknown): string {
  return fatalClassLine(who, fatalClassOf(error));
}
