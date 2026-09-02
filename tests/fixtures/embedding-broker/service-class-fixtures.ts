/**
 * CP-063 Stage A — foreground and background fixtures for the §4.5 `serviceClass` mechanism.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 * Authorized at §7.2a: *"Foreground and background fixtures driving the §4.5 `serviceClass`
 * mechanism. **Replaces `broker-spy.ts` in the Stage-A set at Rev 30** — the spy belongs with
 * the dynamic census it serves, which is now Phase D."*
 *
 * ## What a "fixture" has to be here, and what it must NOT be
 *
 * §9.1 item 19(b): *"a **façade/context test** driving the §4.5 `serviceClass` mechanism with
 * **foreground and background fixtures** and asserting the emitted request frame carries the
 * class the caller supplied. **Negative control: a fixture supplying the opposite class
 * produces the opposite wire value.**"*
 *
 * A fixture is therefore a **stand-in for a production call site** — something that holds an
 * `EmbeddingProvider` and calls it, exactly as a §2.4 producer will once Phase D wires one.
 * It is deliberately *not* a spy on the provider: a spy would observe the call, whereas the
 * property under test is what reaches the **wire**. §4.5 is explicit that Stage A must prove
 * *"that a façade or context value produces the correct wire field"*, while *"Phase D asserts
 * what the real, newly-wired call sites actually do."*
 *
 * The fixtures below therefore know **nothing** about `serviceClass`. Each receives a
 * provider and calls the ordinary three-method interface. That is the whole point: if a
 * fixture could name the class, the test would be asserting the fixture rather than the
 * mechanism, and the negative control would pass on an implementation that simply echoed
 * whatever it was handed.
 */

/**
 * The provider surface a §2.4 producer sees.
 *
 * Structurally identical to `src/types.ts`'s `EmbeddingProvider`, restated so a fixture can
 * be typed without importing SAMS's public type into the broker test population. The census
 * test asserts this shape against the real declaration, so drift fails rather than compiles.
 */
export interface ProducerFacingProvider {
  embedDocument(text: string): Promise<Float32Array | null>;
  embedQuery(text: string): Promise<Float32Array | null>;
  embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]>;
  readonly dimensions: number;
  readonly modelId: string;
}

export interface FixtureResult {
  readonly label: string;
  readonly vectors: (Float32Array | null)[];
}

/**
 * A **foreground** producer: §2.4 item 4, a state write that embeds content before the
 * database transaction. It calls `embedDocument` — the same method a background drain calls,
 * which is precisely why §4.5 says the class *"must be carried"* by something other than the
 * method name.
 */
export async function foregroundStateWriteFixture(
  provider: ProducerFacingProvider,
  text = 'a state entry being written',
): Promise<FixtureResult> {
  return { label: 'foreground-state-write', vectors: [await provider.embedDocument(text)] };
}

/**
 * A **background** producer: §2.4 item 7, a pending-file drain. It calls the *same*
 * `embedDocument` method with the same shape of input as the foreground fixture above.
 *
 * The two fixtures are deliberately near-identical. A negative control that differed in
 * method, arity or content would let the test pass on an implementation that inferred the
 * class from the call rather than carrying it — which is the exact inference §4.5 says is
 * impossible (*"foreground state writes and background drains both call `embedDocument`"*).
 */
export async function backgroundDrainFixture(
  provider: ProducerFacingProvider,
  text = 'a pending file chunk being drained',
): Promise<FixtureResult> {
  return { label: 'background-drain', vectors: [await provider.embedDocument(text)] };
}

/** A background batch drain, so the class is also exercised on the `document_batch` kind. */
export async function backgroundBatchDrainFixture(
  provider: ProducerFacingProvider,
  texts: string[] = ['chunk one', 'chunk two', 'chunk three'],
): Promise<FixtureResult> {
  return { label: 'background-batch-drain', vectors: await provider.embedDocumentBatch(texts) };
}

/** A foreground query producer: §2.4 items 1-3, a prompt or search query embedding. */
export async function foregroundQueryFixture(
  provider: ProducerFacingProvider,
  text = 'a user search query',
): Promise<FixtureResult> {
  return { label: 'foreground-query', vectors: [await provider.embedQuery(text)] };
}
