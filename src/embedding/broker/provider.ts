/**
 * CP-063 Stage A — the `EmbeddingProvider` transport façade, and the frozen `serviceClass` form.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 * Frozen by: §3.3 (broker state boundary), §4.5 (request schema and the `serviceClass`
 * decision), §4.6 (all-or-none and the one-event rule), §4.7 (the caller timeout table),
 * §7.2a (this file's contents), §9.1 items 19, 20, 21.
 *
 * ## The `serviceClass` form is DECIDED HERE, and §4.5 requires exactly one of two
 *
 * §4.5: *"The current provider interface is `embedQuery` / `embedDocument` /
 * `embedDocumentBatch`; no call carries service context, and foreground state writes and
 * background drains both call `embedDocument`. Something must carry the bit. **Freeze one of
 * two forms at Stage A** — an internal request-context argument on the provider methods, or
 * separate foreground/background provider façades over one client."*
 *
 * **FROZEN: separate foreground/background façades over one shared client.** Three reasons,
 * in the order that decided it:
 *
 * 1. **The context-argument form is not reachable at Stage A without modifying
 *    `src/types.ts`.** `EmbeddingProvider` is declared there and re-exported by
 *    `src/index.ts` as public package API; §7.2a states *"Rev 28 expects NO modification to
 *    any existing SAMS source file"* and names `types.ts` specifically as the surface Rev 27
 *    wrongly listed. A class may *accept* an extra optional parameter and still satisfy the
 *    interface structurally — but a caller holding an `EmbeddingProvider`-typed reference
 *    cannot *pass* it without the declaration widening. The bit would be unreachable through
 *    the very interface it must travel on. This alone is decisive.
 * 2. **A class carried by the instance cannot be forgotten; an optional argument defaults
 *    silently.** The failure §4.5 exists to prevent is foreground and background arriving
 *    *"indistinguishable to the supervisor."* An omitted optional argument reproduces exactly
 *    that, with no type error and no runtime signal. Obtaining a façade requires naming a
 *    class, so the omission has no expression.
 * 3. **Phase D's wiring becomes provider *selection*, not a call-shape change.** §4.5:
 *    *"Either is a change to the provider interface, not to the callers' logic."* Selecting
 *    which façade a construction site receives is a smaller and more auditable Phase-D diff
 *    than threading a context value through every producer in §2.4.
 *
 * **What would reverse it.** A Phase-D call site that must switch class *per call* on one
 * logical provider handle — so that selection at wiring time cannot express the requirement.
 * Then the context-argument form is right, and it needs its own authorization for the
 * `src/types.ts` amendment. No such site is known in §2.4's seven producers: each is a
 * distinct construction context.
 *
 * ## This façade prefixes NOTHING, and that is the incumbent's contract
 *
 * `NomicEmbeddingProvider.embedDocument` prepends `search_document: ` **internally**
 * (`write/embedding.ts:884`, and its own doc comment: *"callers pass raw text"*). The worker
 * calls that same method, so the prefix is applied in the worker's provider. A façade that
 * prefixed would double-prefix every document and change every vector — silently, since the
 * result is still a finite normalized 768-vector. The prefixes are pinned in the compared
 * core (`queryPrefix`/`documentPrefix`) precisely so the two sides cannot disagree about who
 * applies them.
 *
 * ## A one-item batch is routed as a SCALAR document, and this is parity-critical
 *
 * The incumbent's `embedDocumentBatch` opens with
 * `if (texts.length === 1) return [await this.embedDocument(texts[0])];`
 * (`write/embedding.ts:911`). Under CPU/q8 the scalar and batch paths are **not** bitwise
 * equal — measured 18 of 18 divergent at evidence §13, and the compared core records the
 * property as `batchCompositionDependent`. Routing a one-item call to `document_batch` would
 * therefore return *different vectors than SAMS produces today* for the same input. This is
 * not an optimization; it is what keeps the façade faithful to the path A1 proved.
 *
 * ## Client purity (§9.1 item 21)
 *
 * *"the client path — `client.ts`, `provider.ts`, `execution-profile.ts`, `availability.ts`
 * and transitive imports — loads no `write/embedding.ts`, Transformers, ORT, or model code
 * and acquires no realm guard."* Nothing here names a model module, and §7.2a adds that this
 * file *"does not acquire a CP-062 realm guard; only the worker is a model-owning provider."*
 * The `EmbeddingProvider` shape is declared structurally below rather than imported from
 * `src/types.ts`, so this module's import closure stays inside the broker area.
 */

import {
  BrokerRealmMirror,
  AvailabilitySeam,
  type RealmAvailabilityHooks,
} from './availability.js';
import {
  newCallAttribution,
  newCallEvents,
  type BrokerClient,
  type CallAttribution,
  type CallEvents,
} from './client.js';
import type { BindingId, ComparedCore } from './execution-profile.js';
import type { BrokerStartupDetail } from './custody-backend.js';
import { MAX_BATCH_ITEMS, type ServiceClass } from './protocol.js';
import type { EmbeddingAttribution, EmbeddingFailureClass, QueryCallOptions, QueryEmbeddingMiss } from '../../types.js';

/* ------------------------------------------------------------------------- */
/* The interface, declared structurally                                       */
/* ------------------------------------------------------------------------- */

/**
 * The exact shape of `src/types.ts`'s `EmbeddingProvider`, restated here.
 *
 * Deliberately **not** `import type { EmbeddingProvider } from '../../types.js'`. A type-only
 * import is erased at runtime, so it would not affect the runtime census — but the *static*
 * import closure §9.1 items 7/21 assert is computed from specifier nodes, and `types.ts`
 * would enter it. Keeping the broker's declared surface inside the broker area is what makes
 * the purity property hold by construction rather than by the accident of what `types.ts`
 * happens to import today.
 *
 * A structural restatement can drift from its original. `embedding-broker-producer-census`
 * asserts this shape against the real declaration, so drift fails a test rather than
 * compiling.
 */
export interface BrokerProviderSurface {
  embedDocument(text: string): Promise<Float32Array | null>;
  embedQuery(text: string): Promise<Float32Array | null>;
  embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]>;
  readonly dimensions: number;
  readonly modelId: string;
}

/* ------------------------------------------------------------------------- */
/* Attribution — §13.1a(I), additive to the surface above                     */
/* ------------------------------------------------------------------------- */

/**
 * A vector and the binding that produced it.
 *
 * ## Additive, because the surface above may not change
 *
 * §13.1a(I) requires new writes to record the profile a vector was produced under, and B5 (c)
 * makes that a live question rather than a constant: after §4.10's latch the same provider
 * instance returns vectors from `cpu/q8` where it previously returned `webgpu/fp16`. But
 * `EmbeddingProvider` is declared in `src/types.ts`, which §7.2a puts out of scope, and
 * {@link BrokerProviderSurface} is asserted against that declaration by
 * `embedding-broker-producer-census`. So the attribution cannot ride on the existing return
 * types; it is a **parallel entry point**, and the plain methods delegate to it so there is
 * one implementation and the two cannot drift.
 *
 * ## `binding` is null exactly when `vector` is null
 *
 * An all-null result is the broker's failure shape (§4.6), and a failure produced no vector
 * under any binding. Reporting the connection's binding there would attribute a vector that
 * does not exist — and a caller filtering on `binding !== null` would then persist a null.
 */
export interface AttributedVector {
  readonly vector: Float32Array | null;
  readonly binding: BindingId | null;
  readonly attribution?: EmbeddingAttribution | null;
  readonly miss?: QueryEmbeddingMiss;
  /** CP-stm-111 v0.5.1, document calls: set only when no vector came back. */
  readonly failureClass?: EmbeddingFailureClass;
}

/**
 * A batch's vectors with the binding each was produced under — same length as `vectors`,
 * positionally aligned.
 *
 * **Per item rather than per call, and the >128 partition is why.** One
 * `embedDocumentBatch` above {@link MAX_BATCH_ITEMS} issues ⌈n/128⌉ wire requests, and a
 * §4.10 latch between two of them is exactly the case this whole change exists for — so the
 * chunks can genuinely disagree. A single per-call binding would have to either lie about one
 * chunk or report null for a batch that produced vectors. Attributing each chunk's items to
 * that chunk's binding costs one `map` and cannot be wrong.
 *
 * The partition branch is unreachable from today's producers (all clamp at 128 — measured, see
 * {@link BrokerEmbeddingProvider.embedDocumentBatch}), which is the same reason it had to be
 * built correctly now: it exists so Phase-D wiring can exceed 128.
 */
export interface AttributedVectors {
  readonly vectors: readonly (Float32Array | null)[];
  readonly bindings: readonly (BindingId | null)[];
  readonly attributions?: readonly (EmbeddingAttribution | null)[];
  /** CP-stm-111 v0.5.1: set only when every vector is null. */
  readonly failureClass?: EmbeddingFailureClass;
}

/**
 * CP-stm-111 v0.5.1: only `model_unavailable` (a live, ready worker's model produced no vector) can be caused by
 * one input. No answered request (absent, starting, refused connection) and every other §4.6 reason is a
 * service condition, which CP-106's recovery owns.
 */
function failureClassOf(attribution: CallAttribution): EmbeddingFailureClass {
  if (attribution.failure === 'input_refused') return 'input_too_long';
  return attribution.failure === 'model_unavailable' ? 'model' : 'service';
}

function refusedInputs(items: number): AttributedVectors {
  return { vectors: Array(items).fill(null), bindings: Array(items).fill(null),
    attributions: Array(items).fill(null), failureClass: 'input_too_long' };
}

/** Pair each vector with the binding its wire request was issued under. See {@link AttributedVector}. */
function attribute(
  vectors: readonly (Float32Array | null)[],
  attribution: CallAttribution,
): (BindingId | null)[] {
  return vectors.map((vector) => (vector === null ? null : attribution.binding));
}

/* ------------------------------------------------------------------------- */
/* The façade                                                                 */
/* ------------------------------------------------------------------------- */

export class BrokerEmbeddingProvider implements BrokerProviderSurface {
  private readonly client: BrokerClient;

  /**
   * The host-realm mirror this façade reports **settled success** to (CP-063 B3).
   *
   * This field replaces Stage A's `availability: AvailabilitySeam`, which was assigned in the
   * constructor and never read — the *"false responsibility"* §6's non-gating hygiene item
   * requires be made real or removed. It is now real and it is read on every successful call.
   *
   * The failure direction does **not** flow through here: the mirror subscribes to the seam
   * itself, so failures reach the realm without the façade mediating them. Only recovery
   * needs the façade, because the seam carries no success events by construction (§9.1
   * item 20: *"successful embeddings emit no availability event"*).
   *
   * `null` leaves the broker realm-silent — Stage-A behaviour exactly, and the state every
   * non-B3 test constructs, so wiring the mirror cannot perturb suites that never asked for
   * it. Production selection of a non-`null` mirror is Phase-D caller wiring, which §7.2b
   * excludes from Stage B.
   */
  private readonly realm: BrokerRealmMirror | null;

  /**
   * The one bit §4.5 requires, carried by the instance.
   *
   * `readonly` and set once at construction: there is no setter, so nothing downstream can
   * reclassify a façade after a call site has been wired to it.
   */
  readonly serviceClass: ServiceClass;

  /**
   * Reported from the profile the client was **constructed** against, not from a peer's answer.
   *
   * `EmbeddingProvider` exposes `dimensions` and `modelId` synchronously, before any
   * connection exists, so they cannot be read from a live worker — and being `readonly`, they
   * cannot track a broker that changes binding underneath them either.
   *
   * **They do not have to, and B5 (c) is what makes that a guarantee rather than a hope.**
   * Stage A's warrant was *"§4.4 makes the client refuse any peer whose `executionProfile` is
   * not exact-equal"*; that is no longer literally true, so the warrant is now the shape of
   * the follow guard: `model` and `dimensions` are fields a *binding* does not determine, so
   * `profileFollowVerdict` puts them in the residue it requires to be exact-equal, and refuses
   * outright any peer that shares this client's binding without matching the whole core. A
   * followed binding therefore agrees with these two fields by construction. Had the guard
   * exempted them, these `readonly` fields would have become false the moment a broker latched
   * — which is the concrete reason the residue is defined by exclusion rather than by listing
   * what must match.
   *
   * What this pair must **not** be read as is the binding. That changes, and it is published
   * by {@link BrokerEmbeddingProvider.servedBinding}.
   */
  readonly dimensions: number;
  readonly modelId: string;

  constructor(client: BrokerClient, serviceClass: ServiceClass, realm: BrokerRealmMirror | null = null) {
    this.client = client;
    this.serviceClass = serviceClass;
    this.realm = realm;
    const profile: ComparedCore = client.expectedProfile();
    this.dimensions = profile.dimensions;
    this.modelId = profile.model;
  }

  /**
   * The binding the broker is currently serving this façade, or `null` before the first
   * connection is adopted.
   *
   * A method rather than a `readonly` field, and that is the substance of it: `dimensions` and
   * `modelId` are fixed at construction because the follow guard guarantees they cannot move,
   * and the binding is the thing that *does* move. Publishing it through the same immutable
   * shape would have been the quiet lie this change exists to remove.
   *
   * For recording which binding produced a **particular** vector, use the attributed calls
   * rather than reading this afterwards — see {@link AttributedVector}.
   */
  servedBinding(): BindingId | null {
    return this.client.servedBinding();
  }
  get startup_detail(): BrokerStartupDetail | undefined { return this.client.startup_detail; }
  get embeddingMode() { return this.client.embeddingMode; }
  get brokerRuntimeDirectory() { return this.client.runtimeDirectory; }
  get embeddingModeSource() { return this.client.embeddingModeSource; }
  get embeddingModeAnomaly() { return this.client.embeddingModeAnomaly; }
  get embeddingModeConflict() { return this.client.embeddingModeConflict; }
  get lastProducedAttribution(): EmbeddingAttribution | null { return this.client.lastProducedAttribution ?? null; }
  registerGpuRecoveryEpisode(): void { this.realm?.registerRecoveryIncident(); }

  /**
   * Report recovery when the broker actually produced a vector.
   *
   * **The discrimination is "a vector came back", not "the call returned".** An all-null
   * result is the broker's failure shape (§4.6, all-or-none per request), and the empty batch
   * writes no wire request at all — neither is evidence the service recovered, and treating
   * either as recovery would clear a live condition while embeddings were still unavailable,
   * and would now also dispatch a false recovery notice.
   */
  private settled(vectors: readonly (Float32Array | null)[]): void {
    if (this.realm === null) return;
    for (const vector of vectors) {
      if (vector !== null) { this.realm.recordSuccess(); return; }
    }
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    return (await this.embedQueryAttributed(text)).vector;
  }

  async embedQueryAttributed(text: string, options?: QueryCallOptions): Promise<AttributedVector> {
    const attribution = newCallAttribution();
    const result = await this.client.embed({
      kind: 'query',
      texts: [text],
      serviceClass: this.serviceClass,
      ...(options?.foregroundPatienceMs !== undefined ? { foregroundPatienceMs: options.foregroundPatienceMs } : {}),
    }, newCallEvents(), attribution);
    this.settled(result);
    const vector = result[0] ?? null;
    return { vector, binding: vector === null ? null : attribution.binding,
      attribution: vector === null ? null : attribution.attribution,
      ...(vector === null ? { miss: attribution.failure === 'input_refused' ? 'input_too_long' : attribution.miss ?? 'refused' } : {}) };
  }

  async embedDocument(text: string): Promise<Float32Array | null> {
    return (await this.embedDocumentAttributed(text)).vector;
  }

  /**
   * {@link BrokerEmbeddingProvider.embedDocument}, with the binding that produced the vector.
   *
   * The plain method delegates here rather than the reverse, so the vector a caller persists
   * and the binding it records beside it come from **one** call and cannot be a pair assembled
   * from two.
   *
    * CP-stm-106 also attributes queries: comparing vectors needs the same provenance
    * as storing them. Both paths capture it before the request is written.
   */
  async embedDocumentAttributed(text: string): Promise<AttributedVector> {
    return this.embedOne(text, newCallEvents());
  }

  /**
   * The scalar path, with the event budget supplied by whoever owns the caller-visible call.
   *
   * Separate from {@link BrokerEmbeddingProvider.embedDocument} because the partition loop
   * below reaches the scalar path for a trailing chunk of one, and that chunk is **not** its
   * own caller call — it is part of one `embedDocumentBatch`.
   */
  private async embedOne(text: string, call: CallEvents, reportRecovery = true): Promise<AttributedVector> {
    const attribution = newCallAttribution();
    const result = await this.client.embed({
      kind: 'document',
      texts: [text],
      serviceClass: this.serviceClass,
    }, call, attribution);
    if (reportRecovery) this.settled(result);
    const vector = result[0] ?? null;
    return { vector, binding: vector === null ? null : attribution.binding,
      attribution: vector === null ? null : attribution.attribution,
      ...(vector === null ? { miss: attribution.miss ?? 'refused', failureClass: failureClassOf(attribution) } : {}) };
  }

  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    return (await this.embedDocumentBatchAttributed(texts)).vectors as (Float32Array | null)[];
  }

  /**
   * {@link BrokerEmbeddingProvider.embedDocumentBatch}, with each vector's binding.
   *
   * Holds the implementation; the plain method returns this one's `vectors`. Written that way
   * round so the per-chunk attribution is produced by the same loop that produces the vectors
   * — a second pass that re-derived bindings afterwards could not see which chunk an item came
   * from, which is precisely the fact it needs.
   */
  async embedDocumentBatchAttributed(texts: string[]): Promise<AttributedVectors> {
    // Incumbent behaviour, preserved exactly (`write/embedding.ts:910-911`).
    //
    // The empty case is NOT a failure: there was nothing to embed, no wire request is
    // written, and **no availability event is emitted**. Emitting one here would report the
    // broker unavailable on a call that succeeded vacuously.
    if (texts.length === 0) return { vectors: [], bindings: [], attributions: [] };
    const engine = this.client.expectedProfile().profileVersion === '3';

    // **ONE event budget for the whole caller call (§9.1 item 20, F-9).**
    //
    // Item 20 counts *"exactly one typed update"* per non-`ok` outcome, and to a caller one
    // `embedDocumentBatch` is one outcome. Below this method that is not one wire request:
    // the partition path issues ⌈n/128⌉ `embed()` calls, each of which owes its own caller an
    // event — so a wholly failing 300-item batch emitted **three**. The contract held per wire
    // request and broke at the boundary the caller actually sees.
    //
    // Created here rather than only in the partition branch so the property is structural on
    // every path, including ones added later: whatever this method decomposes into, the caller
    // sees one event. Unreachable from today's producers (all ≤128, measured — see below),
    // which is precisely why it needed fixing now: the branch exists so Phase-D wiring can
    // exceed 128, and it diverged from item 20 exactly when Phase D would use it.
    //
    // Residual: `liveAwaiters > 0` is only a proxy for "a caller will emit." Across this shared
    // budget's hypothetical >128 partition loop, a live partition whose latch was spent by an
    // earlier partition suppresses the establishment emit and adds no event — intended at the
    // caller-visible level, but proof that the proxy and latch are not identical. The harmful
    // converse is deterministic: after one partition emits, a later foreground partition can
    // abandon an establishment whose own independent budget then emits a second event. Every
    // current producer remains ≤128, so this is recorded rather than widened into this repair.
    const call = newCallEvents();

    // Parity-critical: see the module note. A one-item batch is the scalar path.
    if (texts.length === 1) {
      const one = await this.embedOne(texts[0]!, call);
      return { vectors: [one.vector], bindings: [one.binding], attributions: [one.attribution ?? null],
        ...(one.failureClass ? { failureClass: one.failureClass } : {}) };
    }

    if (texts.length <= MAX_BATCH_ITEMS) {
      const attribution = newCallAttribution();
      const embedded = await this.client.embed({
        kind: 'document_batch',
        texts,
        serviceClass: this.serviceClass,
      }, call, attribution);
      this.settled(embedded);
      return { vectors: embedded, bindings: attribute(embedded, attribution),
        attributions: embedded.map(vector => vector === null ? null : attribution.attribution),
        ...(embedded.every(vector => vector === null) ? { failureClass: failureClassOf(attribution) } : {}) };
    }

    // §4.5 bounds one `document_batch` request at 1-128 items, so an over-length caller batch
    // is PARTITIONED here rather than refused or clamped. Never more than 128 per request:
    // `encodeEmbeddingRequest` is `JSON.stringify` and validates nothing, so an over-length
    // batch on the wire could exceed §4.6's 2 MiB cap — connection-fatal, failing every other
    // outstanding request rather than yielding one correlatable `invalid_request`.
    //
    // **Why partition rather than mirror the incumbent.** `write/embedding.ts:930-932` clamps
    // to the first 128 and returns a SHORTER array than it was given, silently dropping the
    // tail with no signal — a latent contract violation, not a parity target: no historical
    // vector depends on it, because a caller that lost its tail never had those vectors.
    // Recorded as a pre-existing defect for Phase D; existing source is not modified here.
    //
    // **Measured before choosing this** (pass 6): the maximum batch any of §2.4's producers
    // can send today is **128** — `files/indexer.ts:204` and
    // `lifecycle/state-entry-backfill.ts:36` clamp with `Math.min(maxBatch,
    // EMBEDDING_MAX_BATCH_SIZE)`, `session/session-embeddings.ts:815` chunks at
    // `EMBEDDING_BATCH_SIZE` (64), and `:1306` clamps to `EMBEDDING_MAX_BATCH_SIZE`. So this
    // branch is unreachable from production callers today and changes no current behaviour;
    // it exists so Phase-D wiring cannot reintroduce the dropped tail.
    const out: (Float32Array | null)[] = [];
    // Positionally aligned with `out` by construction: both are pushed from the same chunk,
    // in the same iteration, from the same result. Two arrays rather than one array of pairs
    // because the caller-facing shape is `vectors`, and building pairs only to unzip them
    // would make the aligned-length property depend on a second traversal.
    const outBindings: (BindingId | null)[] = [];
    const outAttributions: (EmbeddingAttribution | null)[] = [];
    for (let start = 0; start < texts.length; start += MAX_BATCH_ITEMS) {
      const chunk = texts.slice(start, start + MAX_BATCH_ITEMS);
      // **A trailing chunk of exactly one takes the SCALAR path, and this is parity-critical.**
      // The incumbent routes a one-item `embedDocumentBatch` to `embedDocument`
      // (`write/embedding.ts:911`), and under CPU/q8 scalar and batch are not bitwise equal
      // (18 of 18 divergent, evidence §13). A 129-item call is 128 + 1: sending that last item
      // as a one-item `document_batch` would return a different vector than SAMS produces
      // today. Each chunk is therefore embedded exactly as the incumbent embeds a batch of
      // that size.
      //
      // The two branches each carry their OWN attribution, and an `if` says so rather than a
      // ternary: `embedOne` opens its own {@link CallAttribution} internally, so a single
      // outer record shared by both branches would be written by one and left null by the
      // other — a trailing chunk of one silently unattributed while every other chunk was
      // correct, which is the shape no length or alignment assertion can see.
      let embedded: readonly (Float32Array | null)[];
      let bindings: readonly (BindingId | null)[];
      let attributions: readonly (EmbeddingAttribution | null)[];
      if (chunk.length === 1) {
        const one = await this.embedOne(chunk[0]!, call, !engine);
        if (one.failureClass === 'input_too_long') return refusedInputs(texts.length);
        embedded = [one.vector];
        bindings = [one.binding];
        attributions = [one.attribution ?? null];
      } else {
        const attribution = newCallAttribution();
        embedded = await this.client.embed({
          kind: 'document_batch',
          texts: chunk,
          serviceClass: this.serviceClass,
        }, call, attribution);
        if (attribution.failure === 'input_refused') return refusedInputs(texts.length);
        bindings = attribute(embedded, attribution);
        attributions = embedded.map(vector => vector === null ? null : attribution.attribution);
      }
      // Results concatenate IN ORDER, and the total is same-length by construction: every
      // chunk returns exactly its own length (all-or-none per request, §4.6), and the chunks
      // partition the input. A failed chunk contributes nulls for its own items only — the
      // mixed array every SAMS call site already reads as FTS-only/pending per item — rather
      // than discarding successful work from the other chunks.
      //
      // Recovery is recorded per chunk rather than once over `out`: a partitioned call can
      // span a broker recovering mid-flight, and the realm condition should end at the chunk
      // that actually produced a vector, not at the end of a long batch.
      if (!engine) this.settled(embedded);
      out.push(...embedded);
      outBindings.push(...bindings);
      outAttributions.push(...attributions);
    }
    if (engine) this.settled(out);
    return { vectors: out, bindings: outBindings, attributions: outAttributions };
  }
}

/* ------------------------------------------------------------------------- */
/* The pair, over one client                                                  */
/* ------------------------------------------------------------------------- */

export interface BrokerProviderPair {
  readonly foreground: BrokerProviderFacade;
  readonly background: BrokerProviderFacade;
}

/** The full additive public façade, independent of a concrete client's lifetime. */
export interface BrokerProviderFacade extends BrokerProviderSurface {
  readonly brokerRuntimeDirectory?: string;
  readonly embeddingMode?: 'gpu' | 'cpu_only';
  readonly embeddingModeSource?: string;
  readonly embeddingModeAnomaly?: string;
  readonly embeddingModeConflict?: boolean;
  readonly lastProducedAttribution?: EmbeddingAttribution | null;
  registerGpuRecoveryEpisode?(): void;
  embedQueryAttributed(text: string, options?: QueryCallOptions): Promise<AttributedVector>;
  readonly serviceClass: ServiceClass;
  readonly startup_detail?: BrokerStartupDetail;
  readonly localUnavailable?:
    | { readonly reason: 'broker_composition_refused'; readonly detail: 'realm_composition_conflict' }
    | { readonly reason: 'broker_unavailable' };
  servedBinding(): BindingId | null;
  embedDocumentAttributed(text: string): Promise<AttributedVector>;
  embedDocumentBatchAttributed(texts: string[]): Promise<AttributedVectors>;
}
export type RetryableBrokerComposition =
  | { readonly kind: 'ready'; readonly providers: BrokerProviderPair }
  | { readonly kind: 'retry'; readonly detail: BrokerStartupDetail }
  | { readonly kind: 'conflict' };

/** Project-owned notification only; never enters or clears process-realm health. */
export type LocalBrokerNotice = (kind: 'unavailable' | 'restored') => void;

/** Only the pre-slot Linux R qualification seam. No fake R/client, second queue,
 * global registry, background poller or negative cache. Both classes share it.
 */
export function createRetryableBrokerProviders(options: {
  readonly modelId: string; readonly dimensions: number; readonly initialDetail: BrokerStartupDetail;
  readonly compose: () => RetryableBrokerComposition;
  readonly onLocalNotice?: LocalBrokerNotice;
  readonly embeddingMode?: 'gpu' | 'cpu_only';
  readonly embeddingModeSource?: string;
  readonly embeddingModeAnomaly?: string;
}): BrokerProviderPair {
  let resolved: BrokerProviderPair | null = null;
  let pending: Promise<BrokerProviderPair | null> | null = null;
  let detail: BrokerStartupDetail | undefined = options.initialDetail;
  let conflict = false;
  // Principal ISC 3872: R is not qualified yet, so there is no realm key and
  // therefore no global episode to enter (or later reclassify/clear). A single
  // project warning spans retries; only an actual vector earns its recovery.
  let localWarning = false;
  const notice = (kind: 'unavailable' | 'restored'): void => {
    try { options.onLocalNotice?.(kind); } catch { /* a notice cannot break embeddings */ }
  };
  const settled = (vectors: readonly (Float32Array | null)[]): void => {
    if (localWarning && vectors.some(vector => vector !== null)) {
      localWarning = false;
      notice('restored');
    }
  };
  const acquire = (): Promise<BrokerProviderPair | null> => {
    if (resolved || conflict) return Promise.resolve(resolved);
    if (pending) return pending;
    pending = Promise.resolve().then(() => {
      const result = options.compose();
      if (result.kind === 'ready') { resolved = result.providers; detail = undefined; }
      else if (result.kind === 'retry') detail = result.detail;
      else { conflict = true; detail = undefined; }
      return resolved;
    }).catch(() => { detail = undefined; return null; }) // unknown failure is generic, never an invented refined cause
      .finally(() => { pending = null; });
    return pending;
  };
  class DeferredFacade implements BrokerProviderFacade {
    get brokerRuntimeDirectory() { return resolved?.[this.serviceClass].brokerRuntimeDirectory; }
    readonly modelId = options.modelId;
    readonly dimensions = options.dimensions;
    readonly embeddingMode = options.embeddingMode ?? 'gpu';
    readonly embeddingModeSource = options.embeddingModeSource ?? 'default';
    get embeddingModeAnomaly() { return resolved?.[this.serviceClass].embeddingModeAnomaly ?? options.embeddingModeAnomaly; }
    get embeddingModeConflict() { return resolved?.[this.serviceClass].embeddingModeConflict ?? false; }
    get lastProducedAttribution() { return resolved?.[this.serviceClass].lastProducedAttribution ?? null; }
    registerGpuRecoveryEpisode(): void { resolved?.[this.serviceClass].registerGpuRecoveryEpisode?.(); }
    constructor(readonly serviceClass: ServiceClass) {}
    get startup_detail(): BrokerStartupDetail | undefined { return resolved?.[this.serviceClass].startup_detail ?? detail; }
    get localUnavailable(): BrokerProviderFacade['localUnavailable'] {
      if (resolved) return resolved[this.serviceClass].localUnavailable;
      return conflict
        ? { reason: 'broker_composition_refused', detail: 'realm_composition_conflict' }
        : { reason: 'broker_unavailable' };
    }
    servedBinding(): BindingId | null { return resolved?.[this.serviceClass].servedBinding() ?? null; }
    private async target(): Promise<BrokerProviderFacade | null> {
      const pair = await acquire();
      if (!pair && !conflict && !localWarning) { localWarning = true; notice('unavailable'); }
      return pair?.[this.serviceClass] ?? null;
    }
    async embedQuery(text: string): Promise<Float32Array | null> {
      return (await this.embedQueryAttributed(text)).vector;
    }
    async embedQueryAttributed(text: string): Promise<AttributedVector> {
      const target = await this.target();
      const value = target ? await target.embedQueryAttributed(text)
        : { vector: null, binding: null, attribution: null, miss: 'refused' as const };
      settled([value.vector]);
      return value;
    }
    async embedDocument(text: string): Promise<Float32Array | null> {
      return (await this.embedDocumentAttributed(text)).vector;
    }
    async embedDocumentAttributed(text: string): Promise<AttributedVector> {
      const target = await this.target();
      const value = target ? await target.embedDocumentAttributed(text) : { vector: null, binding: null };
      settled([value.vector]);
      return value; // SAME-CALL attribution object, not a reconstruction from servedBinding
    }
    async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
      return (await this.embedDocumentBatchAttributed(texts)).vectors as (Float32Array | null)[];
    }
    async embedDocumentBatchAttributed(texts: string[]): Promise<AttributedVectors> {
      if (texts.length === 0) return { vectors: [], bindings: [] };
      const target = await this.target();
      const value: AttributedVectors = target ? await target.embedDocumentBatchAttributed(texts)
        : { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'service' };
      settled(value.vectors);
      return value;
    }
  }
  return { foreground: new DeferredFacade('foreground'), background: new DeferredFacade('background') };
}

/**
 * Both façades over **one** client — which is what §4.5's second form specifies.
 *
 * One client means one discovery, one handshake, one validated generation and one connection
 * shared by both classes. Two clients would mean two handshakes and two pre-handshake slots
 * against §4.4's cap of sixteen, and would let the two classes observe different generations
 * — a state §4.6's generation echo exists to make impossible on a single connection.
 */
export function createBrokerProviders(
  client: BrokerClient,
  availability: AvailabilitySeam,
  realm: RealmAvailabilityHooks | null = null,
): BrokerProviderPair {
  // **CP-063 B3 — ONE mirror per seam, shared by both façades.**
  //
  // Two mirrors over one seam would each open an episode for a single outage, so the first
  // success would clear only its own and leave the realm unavailable with no producer left to
  // clear it. Sharing one is the same reasoning that puts both façades on one client: the two
  // service classes are two views of one broker, and its availability is a property of the
  // broker, not of the class that happened to observe it.
  //
  // `realm === null` (the default) constructs no mirror and leaves the seam unbound —
  // Stage-A behaviour, and what every test that is not about B3 gets.
  const mirror = realm === null ? null : new BrokerRealmMirror(availability, realm);
  return {
    foreground: new BrokerEmbeddingProvider(client, 'foreground', mirror),
    background: new BrokerEmbeddingProvider(client, 'background', mirror),
  };
}
