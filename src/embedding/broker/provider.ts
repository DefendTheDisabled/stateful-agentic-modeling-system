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
  type AvailabilitySeam,
  type RealmAvailabilityHooks,
} from './availability.js';
import { newCallEvents, type BrokerClient, type CallEvents } from './client.js';
import type { ComparedCore } from './execution-profile.js';
import { MAX_BATCH_ITEMS, type ServiceClass } from './protocol.js';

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
   * Reported from the profile the client will *require*, not from a peer's answer.
   *
   * `EmbeddingProvider` exposes `dimensions` and `modelId` synchronously, before any
   * connection exists, so they cannot be read from a live worker. Reporting the expected
   * compared core is honest rather than a guess: §4.4 makes the client refuse any peer whose
   * `executionProfile` is not exact-equal, so a vector this façade returns was produced under
   * exactly this profile or was never returned at all.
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
   * Report recovery when the broker actually produced a vector.
   *
   * **The discrimination is "a vector came back", not "the call returned".** An all-null
   * result is the broker's failure shape (§4.6, all-or-none per request), and the empty batch
   * writes no wire request at all — neither is evidence the service recovered, and treating
   * either as recovery would clear a live condition while embeddings were still unavailable.
   * That is the same false-recovery hazard §13.5.1 names when it forbids a historical-success
   * notice, reached from the other direction.
   */
  private settled(vectors: readonly (Float32Array | null)[]): void {
    if (this.realm === null) return;
    for (const vector of vectors) {
      if (vector !== null) { this.realm.recordSuccess(); return; }
    }
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    const result = await this.client.embed({
      kind: 'query',
      texts: [text],
      serviceClass: this.serviceClass,
    });
    this.settled(result);
    return result[0] ?? null;
  }

  async embedDocument(text: string): Promise<Float32Array | null> {
    return this.embedOne(text, newCallEvents());
  }

  /**
   * The scalar path, with the event budget supplied by whoever owns the caller-visible call.
   *
   * Separate from {@link BrokerEmbeddingProvider.embedDocument} because the partition loop
   * below reaches the scalar path for a trailing chunk of one, and that chunk is **not** its
   * own caller call — it is part of one `embedDocumentBatch`.
   */
  private async embedOne(text: string, call: CallEvents): Promise<Float32Array | null> {
    const result = await this.client.embed({
      kind: 'document',
      texts: [text],
      serviceClass: this.serviceClass,
    }, call);
    this.settled(result);
    return result[0] ?? null;
  }

  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    // Incumbent behaviour, preserved exactly (`write/embedding.ts:910-911`).
    //
    // The empty case is NOT a failure: there was nothing to embed, no wire request is
    // written, and **no availability event is emitted**. Emitting one here would report the
    // broker unavailable on a call that succeeded vacuously.
    if (texts.length === 0) return [];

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
    const call = newCallEvents();

    // Parity-critical: see the module note. A one-item batch is the scalar path.
    if (texts.length === 1) return [await this.embedOne(texts[0]!, call)];

    if (texts.length <= MAX_BATCH_ITEMS) {
      const embedded = await this.client.embed({
        kind: 'document_batch',
        texts,
        serviceClass: this.serviceClass,
      }, call);
      this.settled(embedded);
      return embedded;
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
    for (let start = 0; start < texts.length; start += MAX_BATCH_ITEMS) {
      const chunk = texts.slice(start, start + MAX_BATCH_ITEMS);
      // **A trailing chunk of exactly one takes the SCALAR path, and this is parity-critical.**
      // The incumbent routes a one-item `embedDocumentBatch` to `embedDocument`
      // (`write/embedding.ts:911`), and under CPU/q8 scalar and batch are not bitwise equal
      // (18 of 18 divergent, evidence §13). A 129-item call is 128 + 1: sending that last item
      // as a one-item `document_batch` would return a different vector than SAMS produces
      // today. Each chunk is therefore embedded exactly as the incumbent embeds a batch of
      // that size.
      const embedded = chunk.length === 1
        ? [await this.embedOne(chunk[0]!, call)]
        : await this.client.embed({
          kind: 'document_batch',
          texts: chunk,
          serviceClass: this.serviceClass,
        }, call);
      // Results concatenate IN ORDER, and the total is same-length by construction: every
      // chunk returns exactly its own length (all-or-none per request, §4.6), and the chunks
      // partition the input. A failed chunk contributes nulls for its own items only — the
      // mixed array every SAMS call site already reads as FTS-only/pending per item — rather
      // than discarding successful work from the other chunks.
      //
      // Recovery is recorded per chunk rather than once over `out`: a partitioned call can
      // span a broker recovering mid-flight, and the realm condition should end at the chunk
      // that actually produced a vector, not at the end of a long batch.
      this.settled(embedded);
      out.push(...embedded);
    }
    return out;
  }
}

/* ------------------------------------------------------------------------- */
/* The pair, over one client                                                  */
/* ------------------------------------------------------------------------- */

export interface BrokerProviderPair {
  readonly foreground: BrokerEmbeddingProvider;
  readonly background: BrokerEmbeddingProvider;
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
