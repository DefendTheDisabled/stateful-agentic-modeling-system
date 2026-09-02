/**
 * CP-063 Stage A — the supervisor's class-aware request queue.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 33, Stage-A ordering step 7).
 * Frozen by: CP-063 §5, §5.1, §5.2, §4.5 (receiver-clock rule), §4.6 (`queue_full`,
 * `timeout`), DD-18 (all-or-none), DD-20 (native work is not cancellable).
 *
 * ## What this is, and deliberately is not
 *
 * §5: *"One worker, a few same-user clients, GPU-bound work. What that needs is a small
 * class-aware queue, not a scheduler."* §5.1 enumerates what Rev 22's deterministic
 * multi-class scheduler contained and what was deleted under F5 — lanes, a trusted-producer
 * oracle, native quanta with a charge ledger, EDF ordering, deficit round-robin with credit
 * and debt, a coalesced scheduler tick, four reservation ledgers, tombstone resolution. None
 * of it is here, and none of it is reintroduced under another name. What is here is exactly
 * the set of mechanisms §5.1's right-hand column names.
 *
 * ## Pure and clock-injected, which is a testability decision with a reason
 *
 * This module performs no I/O, owns no timer, and never reads a clock: every entry point
 * that depends on time takes `nowMs`. Three things follow.
 *
 *   1. §9.1 item 6's expiry arm and item 17's displacement arm run **in-process** with a
 *      controlled clock and no real process — §7.2a's "pure framing, queue, availability,
 *      service-class and corpus arms stay in-process where possible".
 *   2. §4.5's **receiver-clock rule** is structurally enforced rather than remembered: this
 *      module never sees a wall-clock time and cannot compare one. The caller converts
 *      `remainingBudgetMs` to a supervisor-local monotonic `expiresAt` on receipt; a clock
 *      skew between processes has no path into this file.
 *   3. The supervisor stays the only actor that touches transport, so a queue defect can
 *      never present as a transport defect.
 *
 * ## Errors: peer-caused are RETURNED, our own are THROWN
 *
 * The same discipline `protocol.ts` states. A refused admission and an expired request are
 * things the world did — they come back as typed values the supervisor turns into `queue_full`
 * and `timeout` frames. A chunk completion whose vector count disagrees with the chunk that
 * was dispatched is *our* bug, and it throws: silently accepting it would corrupt a parent's
 * result ordering, which DD-18's all-or-none contract exists to make impossible.
 *
 * ## The refusal cause is internal and never reaches the wire
 *
 * §4.6 gives one wire reason, `queue_full`, for both caps. {@link QueueRefusalCause} names
 * which cap bound, because §9.1 item 6 requires the global depth cap and the per-connection
 * cap to be shown *"each independently returning `queue_full`"* — a test that cannot tell
 * them apart cannot show independence. It is content-free and stays inside the supervisor.
 */

import type { ServiceClass } from './protocol.js';

/* ------------------------------------------------------------------------- */
/* Configuration                                                              */
/* ------------------------------------------------------------------------- */

export interface QueueConfig {
  /** Total admitted-but-unsettled parents. §5: the memory bound is depth × max request size. */
  readonly globalCap: number;
  /**
   * Slots within {@link globalCap} reserved for `foreground`, enforced reactively by
   * tail-displacement of the background deque. **`0` disables displacement entirely**, which
   * is §9.1 item 17's required negative control — with the reservation disabled the same
   * foreground admission must be refused.
   */
  readonly foregroundReservation: number;
  /** §5 requires `1 ≤ perConnectionCap < globalCap`; equality would enforce nothing. */
  readonly perConnectionCap: number;
  /** Consecutive foreground dispatches after which one background chunk is taken instead. */
  readonly foregroundRunBeforeBackground: number;
  /** Items per dispatch, by class. Injected so a test can chunk at 2 without editing constants. */
  readonly chunkItemsFor: (serviceClass: ServiceClass) => number;
}

/** Thrown for a violated *internal* precondition — our bug, never a peer's. */
export class QueueInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueInvariantError';
  }
}

/* ------------------------------------------------------------------------- */
/* Admission                                                                  */
/* ------------------------------------------------------------------------- */

export interface AdmissionRequest {
  /** Supervisor-assigned and globally unique. NOT the client's `requestId`, which is only
   *  unique per connection (§4.5) and would collide across connections. */
  readonly parentId: string;
  readonly connectionId: string;
  readonly serviceClass: ServiceClass;
  /** `texts.length` — 1 for `query`/`document`, 1–128 for `document_batch` (§4.5). */
  readonly itemCount: number;
  /** §4.5's supervisor-local monotonic deadline, `receivedAt + remainingBudgetMs`. */
  readonly expiresAt: number;
}

/** Which cap bound. Internal; §4.6 sends only `queue_full`. */
export type QueueRefusalCause = 'global_cap' | 'per_connection_cap';

/**
 * A parent settled by the queue rather than by the worker. `reason` is the §4.6 wire value.
 *
 * **Caller contract, because the memory bound depends on it.** This queue holds accounting,
 * not the request `texts` — those stay with the supervisor, keyed by `parentId`. §5's bound
 * is *global depth × maximum request size*, so the supervisor MUST drop a parent's texts as
 * soon as the queue reports it settled, by any route: displaced, expired, failed, or
 * completed. Holding them until `release` would leave the real memory above the stated bound
 * while every count in this module looked correct.
 */
export interface SettledParent {
  readonly parentId: string;
  readonly connectionId: string;
  readonly serviceClass: ServiceClass;
  readonly reason: 'queue_full' | 'timeout' | 'worker_failed';
}

export type AdmissionOutcome =
  | { readonly admitted: true; readonly displaced: readonly SettledParent[] }
  | { readonly admitted: false; readonly reason: 'queue_full'; readonly cause: QueueRefusalCause };

/* ------------------------------------------------------------------------- */
/* Dispatch and completion                                                    */
/* ------------------------------------------------------------------------- */

export interface Dispatch {
  readonly parentId: string;
  readonly connectionId: string;
  readonly serviceClass: ServiceClass;
  /** 0-based, within this parent. */
  readonly chunkIndex: number;
  /** Index into the parent's `texts`. */
  readonly offset: number;
  readonly count: number;
  /** The **parent's original** deadline (§5): a requeued chunk never gets a refreshed one. */
  readonly expiresAt: number;
}

export interface SelectionResult {
  /** Dropped **before** any dispatch was produced, never after (§5, §4.5). */
  readonly expired: readonly SettledParent[];
  readonly dispatch: Dispatch | null;
}

export type ChunkOutcome =
  | { readonly kind: 'more' }
  | { readonly kind: 'complete'; readonly vectors: readonly Float32Array[] }
  /** The parent is no longer live — it was displaced, expired, or failed while its chunk ran. */
  | { readonly kind: 'stale' };

type ParentState = 'queued' | 'dispatching' | 'settling';

interface ParentRecord {
  readonly parentId: string;
  readonly connectionId: string;
  readonly serviceClass: ServiceClass;
  readonly itemCount: number;
  readonly expiresAt: number;
  readonly chunkItems: number;
  nextOffset: number;
  chunkIndex: number;
  state: ParentState;
  accumulated: Float32Array[];
}

/* ------------------------------------------------------------------------- */
/* The queue                                                                  */
/* ------------------------------------------------------------------------- */

export class BrokerQueue {
  private readonly config: QueueConfig;

  /** Parents awaiting their next chunk. A parent that is dispatching or settling is in
   *  neither deque but is still counted in occupancy — §5's outstanding rule. */
  private readonly foreground: ParentRecord[] = [];
  private readonly background: ParentRecord[] = [];

  /**
   * Every admitted parent that has not been released, by id — the single source of accounting
   * truth for both caps.
   *
   * **The two caps count different populations, and §5 says why.** The *global depth cap*
   * "bounds total memory", and memory is queued request text: a settled parent has had its
   * text and accumulated vectors discarded, so it no longer occupies depth. The
   * *per-connection outstanding cap* "bounds any one client", and §5 defines outstanding as
   * "from admission until its final response is written or discarded — not until dispatch",
   * so a settled-but-unreleased parent still occupies its client's slot until the response
   * is written.
   *
   * Conflating them is not academic: counting `settling` parents against the global cap
   * would have let one displacement push occupancy to `globalCap + 1`, breaking the very
   * bound displacement exists to preserve.
   */
  private readonly parents = new Map<string, ParentRecord>();

  /** §5: at most one dispatch is in flight to the worker at a time. */
  private current: Dispatch | null = null;

  private consecutiveForeground = 0;

  constructor(config: QueueConfig) {
    if (!Number.isInteger(config.globalCap) || config.globalCap < 1) {
      throw new QueueInvariantError('globalCap must be a positive integer');
    }
    if (!Number.isInteger(config.perConnectionCap)
      || config.perConnectionCap < 1
      || config.perConnectionCap >= config.globalCap) {
      // §5 states this as `1 ≤ perConnectionCap < globalCap` and gives the reason: a
      // per-connection cap equal to the global cap enforces nothing at all.
      throw new QueueInvariantError('perConnectionCap must satisfy 1 <= perConnectionCap < globalCap');
    }
    if (!Number.isInteger(config.foregroundReservation)
      || config.foregroundReservation < 0
      || config.foregroundReservation > config.globalCap) {
      throw new QueueInvariantError('foregroundReservation must satisfy 0 <= reservation <= globalCap');
    }
    if (!Number.isInteger(config.foregroundRunBeforeBackground) || config.foregroundRunBeforeBackground < 1) {
      throw new QueueInvariantError('foregroundRunBeforeBackground must be a positive integer');
    }
    this.config = config;
  }

  /* ----------------------------------------------------------------------- */
  /* Admission (§5, §9.1 items 6 and 17)                                       */
  /* ----------------------------------------------------------------------- */

  /**
   * §5's class-aware admission.
   *
   * **Order of checks is fixed and documented, because both caps can bind at once and the
   * reported cause must be deterministic for §9.1 item 6's independence arm.** The
   * per-connection cap is tested first: it is the client's own occupancy, it is cheaper, and
   * refusing there does not depend on what other clients are doing.
   *
   * **Displacement, and its bound.** At the global cap a `foreground` admission may displace
   * the **tail** of the background deque — but only while fewer than `foregroundReservation`
   * foreground parents are unsettled. Beyond the reservation, foreground has no further claim:
   * §5 reserves *a fraction* of the cap, and an unbounded preemption right would let
   * foreground starve background outright, which §5's anti-starvation rule forbids.
   *
   * **A displaced background parent may already hold accumulated chunk results.** They are
   * discarded and it answers `queue_full`, per DD-18 — a partial result is never returned.
   * §5 names the tail specifically, so this is not a choice between victims.
   *
   * **Only a *queued* parent can be displaced.** One that is dispatching is inside native
   * work, which DD-20 states is not cancellable; if every background parent is dispatching or
   * settling there is no victim and the admission is refused.
   */
  admit(request: AdmissionRequest): AdmissionOutcome {
    if (this.parents.has(request.parentId)) {
      throw new QueueInvariantError(`parentId ${request.parentId} is already admitted`);
    }
    if (!Number.isInteger(request.itemCount) || request.itemCount < 1) {
      throw new QueueInvariantError('itemCount must be a positive integer');
    }

    if (this.outstandingFor(request.connectionId) >= this.config.perConnectionCap) {
      return { admitted: false, reason: 'queue_full', cause: 'per_connection_cap' };
    }

    const displaced: SettledParent[] = [];

    if (this.liveCount() >= this.config.globalCap) {
      const mayDisplace =
        request.serviceClass === 'foreground'
        && this.liveOfClass('foreground') < this.config.foregroundReservation;

      const victim = mayDisplace ? this.background.pop() : undefined;
      if (!victim) {
        return { admitted: false, reason: 'queue_full', cause: 'global_cap' };
      }
      displaced.push(this.settle(victim, 'queue_full'));
    }

    const chunkItems = this.config.chunkItemsFor(request.serviceClass);
    if (!Number.isInteger(chunkItems) || chunkItems < 1) {
      throw new QueueInvariantError('chunkItemsFor must return a positive integer');
    }

    const record: ParentRecord = {
      parentId: request.parentId,
      connectionId: request.connectionId,
      serviceClass: request.serviceClass,
      itemCount: request.itemCount,
      expiresAt: request.expiresAt,
      chunkItems,
      nextOffset: 0,
      chunkIndex: 0,
      state: 'queued',
      accumulated: [],
    };
    this.parents.set(record.parentId, record);
    this.dequeFor(record.serviceClass).push(record);
    return { admitted: true, displaced };
  }

  /* ----------------------------------------------------------------------- */
  /* Selection (§5, §9.1 item 6)                                               */
  /* ----------------------------------------------------------------------- */

  /**
   * Expire first, then select — in one call, so "dropped at selection, not after dispatch"
   * (§9.1 item 6) is structural rather than a matter of the supervisor's call order.
   *
   * **A dispatching parent is never expired.** Its chunk is inside native work that DD-20
   * states cannot be cancelled; the deadline applies again the moment it returns and the
   * parent is requeued.
   *
   * **The anti-starvation rule is the single exception §5 allows**: take the head of
   * `foreground` unless `foregroundRunBeforeBackground` consecutive foreground dispatches
   * have already happened *and* background work is waiting, in which case take one background
   * chunk and reset the run.
   */
  selectNext(nowMs: number): SelectionResult {
    const expired = this.dropExpired(nowMs);

    if (this.current !== null) return { expired, dispatch: null };

    const forcedBackground =
      this.consecutiveForeground >= this.config.foregroundRunBeforeBackground
      && this.background.length > 0;

    let picked: ParentRecord | undefined;
    if (!forcedBackground && this.foreground.length > 0) {
      picked = this.foreground.shift();
      this.consecutiveForeground += 1;
    } else if (this.background.length > 0) {
      picked = this.background.shift();
      this.consecutiveForeground = 0;
    }

    if (!picked) return { expired, dispatch: null };

    const remaining = picked.itemCount - picked.nextOffset;
    if (remaining < 1) {
      throw new QueueInvariantError(`parent ${picked.parentId} was queued with no items remaining`);
    }
    const count = Math.min(picked.chunkItems, remaining);
    const dispatch: Dispatch = {
      parentId: picked.parentId,
      connectionId: picked.connectionId,
      serviceClass: picked.serviceClass,
      chunkIndex: picked.chunkIndex,
      offset: picked.nextOffset,
      count,
      // §5: a chunk requeued between dispatches carries the PARENT's original deadline.
      expiresAt: picked.expiresAt,
    };
    picked.state = 'dispatching';
    this.current = dispatch;
    return { expired, dispatch };
  }

  /* ----------------------------------------------------------------------- */
  /* Completion (§5, DD-18)                                                    */
  /* ----------------------------------------------------------------------- */

  /**
   * Record a successful chunk. Returns `more` while chunks remain — the parent is requeued at
   * the **tail** of its own class deque, so a long batch interleaves with same-class peers
   * instead of monopolising the worker, and foreground still preempts it because foreground is
   * selected first.
   *
   * On the final chunk the parent moves to `settling` and its accumulated vectors are returned
   * **in input order**. It stays counted in occupancy until {@link release}, because §5 counts a
   * parent outstanding *"until its final response is written or discarded — not until
   * dispatch"*, and a §4.6 frame write can block on backpressure for an unbounded time.
   */
  chunkSucceeded(parentId: string, vectors: readonly Float32Array[]): ChunkOutcome {
    const record = this.parents.get(parentId);
    if (!record || record.state !== 'dispatching') {
      this.clearCurrentIfMatches(parentId);
      return { kind: 'stale' };
    }
    const dispatch = this.current;
    if (!dispatch || dispatch.parentId !== parentId) {
      throw new QueueInvariantError(`chunkSucceeded for ${parentId}, which is not the in-flight dispatch`);
    }
    if (vectors.length !== dispatch.count) {
      // Our bug, not a peer's: accepting it would misalign every later chunk of this parent.
      throw new QueueInvariantError(
        `chunk for ${parentId} returned ${vectors.length} vectors for a dispatch of ${dispatch.count}`,
      );
    }

    record.accumulated.push(...vectors);
    record.nextOffset += dispatch.count;
    record.chunkIndex += 1;
    this.current = null;

    if (record.nextOffset < record.itemCount) {
      record.state = 'queued';
      this.dequeFor(record.serviceClass).push(record);
      return { kind: 'more' };
    }

    record.state = 'settling';
    const out = record.accumulated;
    record.accumulated = [];
    return { kind: 'complete', vectors: out };
  }

  /**
   * DD-18, all-or-none: **every vector accumulated for this parent is discarded** and the
   * caller receives one same-length all-null array. There is no partial status and no null
   * bitmap, so there is nothing to keep.
   */
  chunkFailed(parentId: string, reason: 'worker_failed' | 'timeout'): SettledParent | null {
    const record = this.parents.get(parentId);
    this.clearCurrentIfMatches(parentId);
    if (!record || record.state === 'settling') return null;
    this.removeFromDeque(record);
    return this.settle(record, reason);
  }

  /**
   * §4.6: when a connection dies, outstanding requests on it fail as if disconnected. Returns
   * the parents that were live so the supervisor can drop any bookkeeping; nothing is written
   * to a closed connection.
   *
   * A parent whose chunk is **in flight** is settled here too — the native work continues and
   * its result is discarded on arrival as `stale`, because DD-20 gives no way to cancel it.
   */
  failConnection(connectionId: string, reason: 'worker_failed' | 'timeout' = 'worker_failed'): readonly SettledParent[] {
    const out: SettledParent[] = [];
    for (const record of [...this.parents.values()]) {
      if (record.connectionId !== connectionId || record.state === 'settling') continue;
      this.clearCurrentIfMatches(record.parentId);
      this.removeFromDeque(record);
      out.push(this.settle(record, reason));
    }
    return out;
  }

  /**
   * Free the parent's slot once its final response has been written **or** definitively
   * discarded. Idempotent.
   *
   * **Not calling this leaks a slot permanently**, which is why {@link settlingCount} is
   * exposed: a lifecycle test can assert it returns to zero rather than trusting that every
   * path remembered.
   */
  release(parentId: string): boolean {
    const record = this.parents.get(parentId);
    if (!record) return false;
    if (record.state !== 'settling') {
      throw new QueueInvariantError(`release(${parentId}) before it settled (state ${record.state})`);
    }
    this.parents.delete(parentId);
    return true;
  }

  /* ----------------------------------------------------------------------- */
  /* Accessors — accounting is observable, so a test asserts it rather than    */
  /* inferring it from behaviour                                              */
  /* ----------------------------------------------------------------------- */

  /** Parents still holding request text: `queued` + `dispatching`. **The global depth cap
   *  binds this**, because §5 justifies that cap by memory and a settled parent holds none. */
  occupancy(): number {
    return this.liveCount();
  }

  /** Admitted and not yet released, in any state — what the per-connection cap binds.
   *  §5: all chunks of a chunked batch charge to the same parent, so chunking cannot
   *  multiply a client's occupancy. */
  outstandingFor(connectionId: string): number {
    let n = 0;
    for (const record of this.parents.values()) if (record.connectionId === connectionId) n += 1;
    return n;
  }

  /** Admitted and not yet released, across all connections. Diagnostic; no cap binds it. */
  outstandingTotal(): number {
    return this.parents.size;
  }

  queuedCount(serviceClass: ServiceClass): number {
    return this.dequeFor(serviceClass).length;
  }

  /** Order of the deque, head first — for asserting *which* parent displacement took. */
  queuedIds(serviceClass: ServiceClass): readonly string[] {
    return this.dequeFor(serviceClass).map((r) => r.parentId);
  }

  settlingCount(): number {
    let n = 0;
    for (const record of this.parents.values()) if (record.state === 'settling') n += 1;
    return n;
  }

  inFlight(): Dispatch | null {
    return this.current;
  }

  consecutiveForegroundDispatches(): number {
    return this.consecutiveForeground;
  }

  /* ----------------------------------------------------------------------- */
  /* Internals                                                                */
  /* ----------------------------------------------------------------------- */

  private dequeFor(serviceClass: ServiceClass): ParentRecord[] {
    return serviceClass === 'foreground' ? this.foreground : this.background;
  }

  /** Parents still holding text. Scanned rather than cached: the map is bounded by the
   *  global cap (32 provisionally), so a scan is trivial and cannot drift from the map. */
  private liveCount(): number {
    let n = 0;
    for (const record of this.parents.values()) if (record.state !== 'settling') n += 1;
    return n;
  }

  private liveOfClass(serviceClass: ServiceClass): number {
    let n = 0;
    for (const record of this.parents.values()) {
      if (record.state !== 'settling' && record.serviceClass === serviceClass) n += 1;
    }
    return n;
  }

  /**
   * §4.5: *"The supervisor drops any queued request past its local `expiresAt` before
   * dispatch."*
   *
   * **Boundary, stated because it is a choice.** `nowMs >= expiresAt` expires. At exactly
   * `expiresAt` the caller's transmitted budget is precisely exhausted, so dispatching there
   * would start work with zero budget left. §4.5 bounds `remainingBudgetMs ≥ 1`, so
   * `expiresAt` is always strictly after receipt and this can never expire a request on
   * arrival.
   */
  private dropExpired(nowMs: number): readonly SettledParent[] {
    const out: SettledParent[] = [];
    for (const deque of [this.foreground, this.background]) {
      for (let i = deque.length - 1; i >= 0; i--) {
        const record = deque[i]!;
        if (nowMs >= record.expiresAt) {
          deque.splice(i, 1);
          out.push(this.settle(record, 'timeout'));
        }
      }
    }
    return out;
  }

  private removeFromDeque(record: ParentRecord): void {
    const deque = this.dequeFor(record.serviceClass);
    const i = deque.indexOf(record);
    if (i >= 0) deque.splice(i, 1);
  }

  private clearCurrentIfMatches(parentId: string): void {
    if (this.current && this.current.parentId === parentId) this.current = null;
  }

  /** The single settlement path. Every route to `settling` goes through here so occupancy,
   *  per-connection accounting and DD-18's discard cannot diverge between routes. */
  private settle(record: ParentRecord, reason: SettledParent['reason']): SettledParent {
    record.state = 'settling';
    record.accumulated = [];
    return {
      parentId: record.parentId,
      connectionId: record.connectionId,
      serviceClass: record.serviceClass,
      reason,
    };
  }
}
