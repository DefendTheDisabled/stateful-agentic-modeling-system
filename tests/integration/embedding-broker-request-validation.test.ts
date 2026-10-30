/**
 * Tests — CP-063 §4.5/§4.6 client-side request validation.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 35 + the Principal's Rev-36 dispositions,
 * Stage-A pass 5).
 *
 * ## What this file establishes, and the one arm that actually discriminates
 *
 * §4.6 gives an ordinary caller bug the reason `invalid_request` — *"all-null; **never**
 * resend; this is a client bug"* — and reserves connection-fatal handling for *"a frame that
 * cannot be fully written."* Before this pass the client conflated the two: `client.embed`
 * handed any request straight to `encodeRequestFrame`, whose over-cap **throw** is caught in
 * `exchange` and answered with `drop(connection)`, and `drop` resolves **every** waiter on
 * that connection as `lost`.
 *
 * So the property under test is not "an over-large request is refused" — a client that
 * simply exploded would also refuse it. The property is that **refusing one caller's bad
 * request costs no other caller their in-flight request.** That is the co-tenant arm below,
 * and it is the only one here whose failure mode is invisible to every other assertion: with
 * the guard removed the offending call still returns all-null, still emits one event, and
 * still looks entirely correct — while a concurrent request on the same connection is failed
 * underneath it.
 *
 * This is the §17.7 rule applied deliberately: an arm asserting only on what came *back* from
 * the offending call cannot see the defect, because a fourth guard (`send` refusing a closed
 * connection) produces an identical-looking result. The arm therefore observes **the other
 * request** and **the server**.
 *
 * ## Bounds are shared, not restated
 *
 * `itemCountViolation` (protocol.ts) and `requestFrameFits` (framing.ts) are each used by
 * both the sender and the enforcer they mirror. A test that hard-codes `128` or `2_097_152`
 * would keep passing after someone raised a constant and left the guard behind, so the arms
 * derive their boundaries from the exported constants.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-request-validation.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import {
  FrameReader,
  FramingError,
  REQUEST_FRAME_MAX_BYTES,
  RESPONSE_HEADER_MAX_BYTES,
  encodeRequestFrame,
  encodeResponseFrame,
  requestFrameByteLength,
  requestFrameFits,
} from '../../src/embedding/broker/framing.js';
import {
  MAX_BATCH_ITEMS,
  MAX_TEXT_CHARS,
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  computeProof,
  encodeFailureHeader,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSuccessHeader,
  encodeVectorPayload,
  generateNonce,
  generateToken,
  itemCountViolation,
  parseEmbeddingRequestBytes,
  recoverRequestId,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  vectorContractViolation,
  verifyProof,
  L2_NORM_TOLERANCE,
} from '../../src/embedding/broker/protocol.js';

const PROFILE: ComparedCore = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5',
  modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ',
  documentPrefix: 'search_document: ',
  pooling: 'mean',
  normalize: true,
  dimensions: 768,
  dtype: 'q8',
  executionProvider: 'cpu',
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
});

const GENERATION = 'a'.repeat(32);

let root: string;
const openSockets: Socket[] = [];
const openServers: Server[] = [];

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-reqval-')); });
afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openServers) await new Promise<void>((r) => { s.close(() => { r(); }); });
});

/* ------------------------------------------------------------------------- */
/* A proving server that records what actually reached the wire               */
/* ------------------------------------------------------------------------- */

interface WireServer {
  readonly dir: string;
  /** Requests the server PARSED, re-read with the real receive-side parser. */
  readonly requests: Array<{ requestId: string; kind: string; itemCount: number }>;
  /** Raw frames observed, so "nothing arrived" is a measurement rather than a guess. */
  readonly observed: string[];
  /** Hold a request open instead of answering it, so it can be a co-tenant. */
  answerNext: boolean;
  releaseHeld: () => void;
  /**
   * Emit a payload that is well-FRAMED but violates §4.6's value contract.
   *
   * Deliberately separate from every existing failure mode in this file: the frame, header,
   * count and dimensions are all correct, so `decodeVectorPayload` accepts it and only the
   * value check can reject it. That is what makes an arm using this attributable to
   * {@link vectorContractViolation} rather than to framing.
   */
  corruptNext: 'nan' | 'infinity' | 'zero' | null;
}

/**
 * The server answers with a success frame by default and can be told to **hold** a request
 * unanswered, which is what lets one call be in flight while another is rejected.
 */
async function startWireServer(name: string): Promise<WireServer> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);

  const requests: WireServer['requests'] = [];
  const observed: string[] = [];
  const held: Array<() => void> = [];

  const state: WireServer = {
    dir,
    requests,
    observed,
    answerNext: true,
    releaseHeld: () => { for (const r of held.splice(0)) r(); },
    corruptNext: null,
  };

  const server = createServer((socket) => {
    const reader = new FrameReader('request');
    let nonceC: string | null = null;
    let nonceS: string | null = null;
    let admitted = false;

    socket.on('data', (chunk) => {
      reader.push(Buffer.from(chunk));
      for (;;) {
        const frame = reader.next();
        if (frame === null) break;
        observed.push(frame.json);

        if (!admitted && nonceC === null) {
          const hello = parseHandshakeClientHello(frame.json);
          if (!hello.ok) { socket.destroy(); return; }
          nonceC = hello.value.nonce_c;
          nonceS = generateNonce();
          socket.write(encodeResponseFrame(encodeHandshakeServerProof(
            nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS),
          )));
          continue;
        }

        if (!admitted) {
          const proof = parseHandshakeClientProof(frame.json);
          if (!proof.ok
            || !verifyProof(token, PROOF_DOMAIN_CLIENT, nonceC!, nonceS!, proof.value.proof_c)) {
            socket.destroy();
            return;
          }
          admitted = true;
          socket.write(encodeResponseFrame(encodeHealthObject({
            protocolVersion: PROTOCOL_VERSION,
            buildIdentity: 'sams-test',
            workerGeneration: GENERATION,
            state: 'ready',
            singletonScope: null,
            executionProfile: PROFILE,
            runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
          })));
          continue;
        }

        // Re-parse with the REAL receive-side parser rather than `JSON.parse`. A request the
        // supervisor would reject is not one that "reached the wire" in any useful sense, and
        // this is also what makes the record a statement about the protocol rather than about
        // this fixture's idea of it.
        const parsed = parseEmbeddingRequestBytes(Buffer.from(frame.json, 'utf8'));
        if (!parsed.ok) {
          requests.push({ requestId: 'UNPARSEABLE', kind: 'UNPARSEABLE', itemCount: -1 });
          continue;
        }
        const { requestId, kind, texts } = parsed.value;
        requests.push({ requestId, kind, itemCount: texts.length });

        // This request's 0-based position, captured now (the push above already happened).
        const ordinal = requests.length - 1;
        const answer = (): void => {
          // Each vector carries its PROVENANCE: exactly one component is set, at
          // `ordinal * MAX_BATCH_ITEMS + indexWithinRequest`. That makes a caller-level
          // assertion able to prove ORDER and CHUNK BOUNDARIES across a partitioned call,
          // not merely count the results. For full 128-item chunks the set index equals the
          // caller's global index, so `nonZeroIndex(out[i]) === i` is a single assertion that
          // fails on a mis-ordered, mis-sized, or duplicated chunk.
          const vectors = texts.map((_t, j) => {
            const v = new Float32Array(768);
            v[ordinal * MAX_BATCH_ITEMS + j] = 1;
            // §4.6's value contract, violated in exactly one way and only on request. The
            // frame, header, count and dimensions stay correct, so `decodeVectorPayload`
            // still accepts the payload and the ONLY thing that can reject it is the value
            // check — which is what makes the arm attributable.
            if (state.corruptNext === 'nan') v[0] = Number.NaN;
            else if (state.corruptNext === 'infinity') v[0] = Number.POSITIVE_INFINITY;
            else if (state.corruptNext === 'zero') v.fill(0);
            return v;
          });
          socket.write(encodeResponseFrame(
            encodeSuccessHeader(requestId, GENERATION, texts.length),
            encodeVectorPayload(vectors),
          ));
        };
        if (state.answerNext) answer();
        else held.push(answer);
      }
    });
    socket.on('error', () => { /* the arm's client may drop first */ });
  });

  openServers.push(server);
  await new Promise<void>((resolve) => { server.listen(endpoint, () => { resolve(); }); });
  return state;
}

function makeClient(
  dir: string,
  seam: AvailabilitySeam,
  expected: ComparedCore = PROFILE,
): { client: BrokerClient; connects: () => number } {
  let connects = 0;
  const client = new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: expected, embeddingMode: expected.executionProvider === 'cpu' ? 'cpu_only' : 'gpu', handshakeTimeoutMs: 2_000 },
    {
      connect: (endpoint) => {
        connects += 1;
        return new Promise((resolve, reject) => {
          const socket = connect(endpoint);
          openSockets.push(socket);
          socket.once('connect', () => { resolve(socket as never); });
          socket.once('error', reject);
        });
      },
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
    },
  );
  return { client, connects: () => connects };
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

const allNull = (v: readonly (Float32Array | null)[]): boolean => v.every((x) => x === null);

/* ========================================================================= */
/* The shared predicates — one definition cannot drift from itself           */
/* ========================================================================= */

describe('CP-063 §4.5 — the item-count bound is stated once, for both directions', () => {
  test('`itemCountViolation` accepts exactly what §4.5 permits, at both edges', () => {
    // Scalar kinds: exactly one.
    expect(itemCountViolation('query', 1)).toBeNull();
    expect(itemCountViolation('document', 1)).toBeNull();
    expect(itemCountViolation('query', 0)).not.toBeNull();
    expect(itemCountViolation('query', 2)).not.toBeNull();

    // §4.5: *"1–128 items for `document_batch`"*. Both edges, and both sides of both edges.
    expect(itemCountViolation('document_batch', 0)).not.toBeNull();
    expect(itemCountViolation('document_batch', 1)).toBeNull();
    expect(itemCountViolation('document_batch', MAX_BATCH_ITEMS)).toBeNull();
    expect(itemCountViolation('document_batch', MAX_BATCH_ITEMS + 1)).not.toBeNull();
  });

  test('the RECEIVE side rejects exactly what the predicate rejects', () => {
    // The point of sharing: if the two ever disagree, one of them is not enforcing §4.5.
    // Driving the real parser is what makes this a statement about the wire contract rather
    // than about the helper in isolation.
    const encode = (kind: string, n: number): Buffer => Buffer.from(JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'r1',
      executionProfile: PROFILE,
      kind,
      serviceClass: 'foreground',
      remainingBudgetMs: 2_000,
      texts: Array.from({ length: n }, () => 'x'),
    }), 'utf8');

    for (const [kind, n] of [
      ['document_batch', 1], ['document_batch', MAX_BATCH_ITEMS],
      ['document_batch', 0], ['document_batch', MAX_BATCH_ITEMS + 1],
      ['query', 1], ['query', 2], ['document', 1], ['document', 0],
    ] as const) {
      const parserAccepts = parseEmbeddingRequestBytes(encode(kind, n)).ok;
      const predicateAccepts = itemCountViolation(kind, n) === null;
      expect({ kind, n, parserAccepts }).toEqual({ kind, n, parserAccepts: predicateAccepts });
    }
  });
});

describe('CP-063 §4.6 — the frame cap is stated once, beside the encoder', () => {
  test('`requestFrameFits` is exact at the cap, and counts the length prefix', () => {
    // The prefix is part of the frame, so a predicate that measured only the body would pass
    // a frame four bytes over the cap — which the encoder would then throw on.
    const bodyAtCap = 'x'.repeat(REQUEST_FRAME_MAX_BYTES - 4);
    expect(requestFrameByteLength(bodyAtCap)).toBe(REQUEST_FRAME_MAX_BYTES);
    expect(requestFrameFits(bodyAtCap)).toBe(true);
    expect(requestFrameFits(`${bodyAtCap}x`)).toBe(false);
  });

  test('UTF-8 byte length is measured, not JavaScript character length', () => {
    // A multi-byte character costs more on the wire than in `String.length`. A predicate
    // using `.length` would under-count and let an over-cap frame through to the encoder.
    const multibyte = '\u00e9';
    expect(multibyte.length).toBe(1);
    expect(requestFrameByteLength(multibyte)).toBe(4 + 2);
  });

  test('DERIVATION — no §4.5-conforming request can reach the cap through its texts', () => {
    // §4.6 derives the 2 MiB cap as `128 × 2,048 × 6` worst-case escaped bytes plus envelope.
    // This asserts the derivation still holds against the live constants, so raising
    // `MAX_BATCH_ITEMS` or `MAX_TEXT_CHARS` without revisiting §4.6 fails HERE — at the
    // arithmetic — rather than in production as a connection-fatal write.
    const worstCaseTextBytes = MAX_BATCH_ITEMS * MAX_TEXT_CHARS * 6;
    expect(worstCaseTextBytes).toBe(1_572_864);
    expect(worstCaseTextBytes).toBeLessThan(REQUEST_FRAME_MAX_BYTES);

    // And the real encoder agrees: a maximal conforming batch of astral characters — the
    // worst case for JSON `\uXXXX` escaping — fits with room for the envelope.
    const maximal = JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'c'.repeat(64),
      executionProfile: PROFILE,
      kind: 'document_batch',
      serviceClass: 'background',
      remainingBudgetMs: 6_000,
      texts: Array.from({ length: MAX_BATCH_ITEMS }, () => '\u{1F600}'.repeat(MAX_TEXT_CHARS / 2)),
    });
    expect(requestFrameFits(maximal)).toBe(true);
  });
});

/* ========================================================================= */
/* The guards, driven through the real client                                */
/* ========================================================================= */

describe('CP-063 §4.5 — an over-count batch is refused locally', () => {
  test('129 items: one `invalid_request`, same-length all-null, and NO connection opened', async () => {
    const server = await startWireServer('overcount');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, connects } = makeClient(server.dir, seam);

    const texts = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => `t${i}`);
    const out = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    // DD-18: same-length all-null, measured against the CALLER's length — not the bound.
    expect(out).toHaveLength(MAX_BATCH_ITEMS + 1);
    expect(allNull(out)).toBe(true);
    // §9.1 item 20: exactly one typed event, and the specific reason rather than a vaguer one.
    expect(events.map((e) => e.reason)).toEqual(['invalid_request']);
    // The refusal precedes discovery entirely: a caller bug causes no connect, no election
    // and no spawn. This is also what makes the reason attributable — nothing else ran.
    expect(connects()).toBe(0);
    expect(server.observed).toEqual([]);
    await client.close();
  });

  test('CONFUSABLE POSITIVE — 128 items on the same path DOES reach the wire', async () => {
    // One item different. Without this the arm above passes on a client that refuses every
    // batch, or that cannot connect to this server at all.
    const server = await startWireServer('atbound');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, connects } = makeClient(server.dir, seam);

    const texts = Array.from({ length: MAX_BATCH_ITEMS }, (_, i) => `t${i}`);
    const out = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    expect(out).toHaveLength(MAX_BATCH_ITEMS);
    expect(allNull(out)).toBe(false);
    expect(events).toEqual([]);
    expect(connects()).toBe(1);
    // Arrival-calibrated: the server PARSED it with the real parser, at the right count.
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.kind).toBe('document_batch');
    expect(server.requests[0]!.itemCount).toBe(MAX_BATCH_ITEMS);
    await client.close();
  });

  test('a scalar kind carrying two texts is refused before the wire', async () => {
    const server = await startWireServer('scalar-two');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, connects } = makeClient(server.dir, seam);

    const out = await client.embed({ kind: 'query', texts: ['a', 'b'], serviceClass: 'foreground' });
    expect(out).toHaveLength(2);
    expect(allNull(out)).toBe(true);
    expect(events.map((e) => e.reason)).toEqual(['invalid_request']);
    expect(connects()).toBe(0);
    await client.close();
  });
});

describe('CP-063 §4.6 — the writer-side cap, and an honest record of its reachability', () => {
  /**
   * **No behavioural arm drives `embed()`'s frame-cap branch, and none is claimed here.**
   *
   * I attempted one and it failed in a way worth recording, because the failure is the
   * evidence. The plan was a client configured with a pathologically large
   * `executionProfile`, on the reasoning that the profile is caller-supplied and is
   * serialized into every request. That client never reaches the request path at all: it is
   * refused at `onHealth` with `refused_profile`, because the server cannot publish a
   * matching profile — a health frame is capped at 8,192 bytes, and a profile big enough to
   * blow the 2 MiB request cap cannot fit in one.
   *
   * That closes the last route. The branch is kept because §4.6 says *"Both sides enforce
   * both caps"* — it is required, not defensive — but its correctness is established by the
   * two arms below rather than by a live call, and §13.3 must not record it as behaviourally
   * proven.
   */
  test('the local predicate and the ENCODER agree exactly, at the cap and one byte past', () => {
    // This is what makes the guard correct if a future change ever opens a route to it: the
    // client's local refusal must fire on precisely the inputs the encoder would throw on.
    // Two copies of `4 + byteLength > cap` that disagree by one byte would produce the exact
    // failure the guard exists to prevent — a connection-fatal throw on a caller bug.
    const atCap = 'x'.repeat(REQUEST_FRAME_MAX_BYTES - 4);
    const overCap = `${atCap}x`;

    expect(requestFrameFits(atCap)).toBe(true);
    expect(() => encodeRequestFrame(atCap)).not.toThrow();

    expect(requestFrameFits(overCap)).toBe(false);
    let thrown: unknown = null;
    try { encodeRequestFrame(overCap); } catch (e) { thrown = e; }
    // Asserting the REASON, not merely that something threw: an unrelated failure (an
    // allocation error, say) would satisfy a bare `toThrow` and prove nothing about the cap.
    expect(thrown).toBeInstanceOf(FramingError);
    expect((thrown as FramingError).reason).toBe('oversize_prefix');
  });

  test('UNREACHABILITY — the health cap is what closes the envelope route', () => {
    // The measurement behind the source comment, asserted rather than asserted-about.
    // If any of these three bounds moves, this arm fails and the reachability claim in
    // `client.ts` must be re-derived rather than inherited.
    const worstCaseTexts = MAX_BATCH_ITEMS * MAX_TEXT_CHARS * 6;
    const worstCaseConnected = worstCaseTexts + RESPONSE_HEADER_MAX_BYTES + 256;
    expect(worstCaseConnected).toBeLessThan(REQUEST_FRAME_MAX_BYTES);

    // And the reason the profile cannot be the route: a compared core large enough to matter
    // cannot be published in a health frame, so no such peer is ever reachable.
    const hugeProfile = { ...PROFILE, model: 'm'.repeat(REQUEST_FRAME_MAX_BYTES) } as ComparedCore;
    const health = encodeHealthObject({
      protocolVersion: PROTOCOL_VERSION,
      buildIdentity: 'sams-test',
      workerGeneration: GENERATION,
      state: 'ready',
      singletonScope: null,
      executionProfile: hugeProfile,
      runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
    });
    expect(Buffer.byteLength(health, 'utf8')).toBeGreaterThan(RESPONSE_HEADER_MAX_BYTES);
    expect(() => encodeResponseFrame(health)).toThrow();
  });
});

/* ========================================================================= */
/* THE DISCRIMINATING ARM — a caller bug is never connection-fatal           */
/* ========================================================================= */

describe('CP-063 §4.6 — refusing one request does not fail another', () => {
  test('a co-tenant request outstanding on the same connection SURVIVES a rejected one', async () => {
    // **This is the arm the guard exists for.** Every other assertion in this file passes on
    // an implementation that answers a bad request by destroying the connection: the bad call
    // still returns all-null and still emits one event. What such an implementation also does
    // is resolve every OTHER waiter on that connection as `lost` — `exchange` catches the
    // encoder throw and calls `drop`, and `drop` fails them all.
    //
    // So the observation is on the co-tenant, not on the offender.
    const server = await startWireServer('cotenant');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);

    // Warm the connection so both calls share one live connection rather than racing
    // discovery. Without this the co-tenant might open its own connection and survive for a
    // reason that has nothing to do with the guard.
    const warm = await client.embed({ kind: 'query', texts: ['warm'], serviceClass: 'foreground' });
    expect(allNull(warm)).toBe(false);
    expect(server.requests).toHaveLength(1);

    // Hold the next request open: it stays outstanding while the bad one is refused.
    server.answerNext = false;
    const cotenant = client.embed({
      kind: 'document_batch',
      texts: ['a', 'b', 'c'],
      serviceClass: 'background',
    });
    // The server must have PARSED it before the offending call runs, or "it survived" would
    // be a statement about a request that never existed.
    await Bun.sleep(150);
    expect(server.requests).toHaveLength(2);

    // Now the caller bug, on the same client and the same connection.
    const bad = await client.embed({
      kind: 'document_batch',
      texts: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => 'x'),
      serviceClass: 'background',
    });
    expect(allNull(bad)).toBe(true);

    // Release the held answer. If the guard were absent the connection would already be
    // destroyed and this resolve would arrive nowhere.
    server.answerNext = true;
    server.releaseHeld();
    const settled = await cotenant;

    // THE assertion: the co-tenant got its vectors. Not "did not throw" — actual vectors.
    expect(settled).toHaveLength(3);
    expect(allNull(settled)).toBe(false);
    // And exactly one event across the whole episode: the offender's. A connection-fatal
    // refusal would have produced a second one for the co-tenant.
    expect(events.map((e) => e.reason)).toEqual(['invalid_request']);
    await client.close();
  }, 20_000);
});

/* ========================================================================= */
/* §4.5 — the FAÇADE partitions an over-length caller batch                  */
/* ========================================================================= */

/**
 * **Layering, because it is easy to misread.** `client.embed` still REFUSES a >128 request —
 * one wire request cannot exceed §4.5's bound, and the arms above prove that. The façade sits
 * above it and partitions, so `client.embed` never sees an over-length batch from
 * `BrokerEmbeddingProvider`. Both behaviours are correct at their own layer.
 *
 * **Why partition rather than mirror the incumbent.** `write/embedding.ts:930-932` clamps to
 * the first 128 and returns a SHORTER array than it was given. Measured this pass: no §2.4
 * producer can send more than 128 today (`indexer.ts:204` and `state-entry-backfill.ts:36`
 * clamp to `EMBEDDING_MAX_BATCH_SIZE`; `session-embeddings.ts:815` chunks at 64; `:1306`
 * clamps), so this branch is unreachable from production callers and changes nothing today.
 */
const nonZeroIndex = (v: Float32Array | null): number => {
  if (v === null) return -1;
  for (let i = 0; i < v.length; i += 1) if (v[i] !== 0) return i;
  return -1;
};

describe('CP-063 §4.5 — over-length caller batches are partitioned, never clamped', () => {
  test('129 items → 128-item batch + a SCALAR trailing item, in order', async () => {
    const server = await startWireServer('part-129');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    const texts = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => `t${i}`);
    const out = await background.embedDocumentBatch(texts);

    // Same length, nothing dropped — the incumbent would have returned 128 here.
    expect(out).toHaveLength(MAX_BATCH_ITEMS + 1);
    expect(allNull(out)).toBe(false);
    expect(out.every((v) => v !== null)).toBe(true);

    // Exactly two wire requests, and NEITHER exceeds the bound.
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]).toEqual({ requestId: 'c1', kind: 'document_batch', itemCount: 128 });

    // **THE parity-critical assertion.** The trailing chunk of one must go out as a SCALAR
    // `document`, exactly as the incumbent routes a one-item batch (`write/embedding.ts:911`).
    // Under CPU/q8 scalar and batch are not bitwise equal (18/18 divergent), so sending this
    // as a one-item `document_batch` would return a different vector than SAMS produces today
    // — a silent parity break that no length or count assertion would catch.
    expect(server.requests[1]).toEqual({ requestId: 'c2', kind: 'document', itemCount: 1 });

    // ORDER, proven by provenance rather than assumed: each vector carries the request
    // ordinal and its index within that request, and for full chunks that equals the caller's
    // global index. A swapped, duplicated or mis-sized chunk fails here.
    expect(out.map(nonZeroIndex)).toEqual(texts.map((_t, i) => i));

    // A successful partitioned call emits NO availability event (§9.1 item 20).
    expect(events).toEqual([]);
    await client.close();
  }, 30_000);

  test('CONFUSABLE POSITIVE — exactly 128 is NOT partitioned', async () => {
    // One item fewer. Without this the arm above would pass on a façade that partitioned
    // every batch, including ones that fit — which would change vectors for every current
    // caller, since batch composition is output-affecting.
    const server = await startWireServer('part-128');
    const seam = new AvailabilitySeam();
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    const out = await background.embedDocumentBatch(
      Array.from({ length: MAX_BATCH_ITEMS }, (_, i) => `t${i}`),
    );

    expect(out).toHaveLength(MAX_BATCH_ITEMS);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.itemCount).toBe(MAX_BATCH_ITEMS);
    expect(server.requests[0]!.kind).toBe('document_batch');
    await client.close();
  }, 30_000);

  test('300 items → 128 + 128 + 44, every chunk within the bound and in order', async () => {
    const server = await startWireServer('part-300');
    const seam = new AvailabilitySeam();
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    const texts = Array.from({ length: 300 }, (_, i) => `t${i}`);
    const out = await background.embedDocumentBatch(texts);

    expect(out).toHaveLength(300);
    expect(out.every((v) => v !== null)).toBe(true);
    expect(server.requests.map((r) => r.itemCount)).toEqual([128, 128, 44]);
    // Derived rather than restated: NO request may exceed the wire bound, whatever the split.
    expect(server.requests.every((r) => r.itemCount <= MAX_BATCH_ITEMS)).toBe(true);
    // A 44-item tail is a batch, not a scalar — only a tail of exactly ONE takes that path.
    expect(server.requests.map((r) => r.kind))
      .toEqual(['document_batch', 'document_batch', 'document_batch']);
    expect(out.map(nonZeroIndex)).toEqual(texts.map((_t, i) => i));
    await client.close();
  }, 30_000);

  /**
   * **F-9 — item 20 is counted where the CALLER can see it, not per wire request.**
   *
   * §9.1 item 20 says *"exactly one typed update"* per non-`ok` outcome. To a caller, one
   * `embedDocumentBatch` is one outcome — but below the façade it is ⌈n/128⌉ `client.embed`
   * calls, each of which owes *its* caller an event. A wholly failing 300-item batch therefore
   * emitted **three**. The contract held per wire request and broke at the boundary the caller
   * actually sees, and no existing arm could tell: every partition arm above is a SUCCESS,
   * and success emits nothing.
   *
   * The branch is unreachable from today's producers (all ≤128, measured at pass 6), which is
   * exactly why it mattered now — it exists so Phase-D wiring can exceed 128, and it diverged
   * from item 20 precisely when Phase D would use it.
   *
   * `corruptNext` is **sticky despite its name**: nothing resets it, so every chunk comes back
   * violating §4.6's value contract. A future change that made it genuinely one-shot would
   * silently turn these arms into single-chunk-failure arms, which establish nothing about
   * F-9 — hence the explicit per-chunk arrival assertions below.
   */
  test('a wholly failing PARTITIONED batch emits exactly ONE event, not one per chunk', async () => {
    const server = await startWireServer('part-fail-300');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    server.corruptNext = 'nan';

    const texts = Array.from({ length: 300 }, (_, i) => `t${i}`);
    const out = await background.embedDocumentBatch(texts);

    // ARRIVAL CALIBRATION: three chunks genuinely went out and were genuinely answered. If
    // the stickiness above ever regressed, this is what fails rather than the event count
    // quietly becoming right for the wrong reason.
    expect(server.requests.map((r) => r.itemCount)).toEqual([128, 128, 44]);
    expect(out).toHaveLength(300);
    expect(allNull(out)).toBe(true);

    // THE ASSERTION: one caller call, one event — whatever the façade decomposed it into.
    expect(events.map((e) => e.reason)).toEqual(['invalid_request']);

    await client.close();
  }, 30_000);

  test('the SCALAR-TAIL partition shares the same budget — 129 items, one event', async () => {
    // A different branch of the same loop: a trailing chunk of exactly one takes the scalar
    // path (`embedDocument`), which is a separate call site and could have kept its own
    // budget while the batch chunks shared one. Two wire requests, still one event.
    const server = await startWireServer('part-fail-129');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    server.corruptNext = 'nan';

    const out = await background.embedDocumentBatch(
      Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => `t${i}`),
    );

    expect(server.requests.map((r) => r.kind)).toEqual(['document_batch', 'document']);
    expect(out).toHaveLength(MAX_BATCH_ITEMS + 1);
    expect(allNull(out)).toBe(true);
    expect(events.map((e) => e.reason)).toEqual(['invalid_request']);

    await client.close();
  }, 30_000);

  test('CONTROL — two SEPARATE caller calls still emit two events', async () => {
    // The confusable negative. "One event" must be a fact about one caller call, not about a
    // client that has stopped emitting — which is what a latch left set across calls would
    // look like, and is the precise defect D-3 removed one layer down.
    const server = await startWireServer('part-fail-two-calls');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    server.corruptNext = 'nan';

    await background.embedDocumentBatch(Array.from({ length: 200 }, (_, i) => `a${i}`));
    await background.embedDocumentBatch(Array.from({ length: 200 }, (_, i) => `b${i}`));

    expect(events.map((e) => e.reason)).toEqual(['invalid_request', 'invalid_request']);
    await client.close();
  }, 30_000);
});

/* ------------------------------------------------------------------------- */
/* §4.6 — the accepted-vector contract                                        */
/* ------------------------------------------------------------------------- */

/**
 * §4.6: *"Before accepting vectors the client validates count, dimensions, componentwise
 * finiteness, and L2 norm within tolerance."*
 *
 * The first two were already enforced by `decodeVectorPayload`; **the value half was not
 * implemented at all** (recorded at evidence §21.7 item 4), so a worker returning 768 NaNs
 * produced a fully "successful" call. That is the silent-corruption shape this proposal is
 * measured against — and NaN is the worst case for it, because `===` compares equal to
 * nothing including itself, so every value-wise comparator downstream stays quiet.
 */
describe('CP-063 §4.6 — accepted-vector contract: finiteness and L2 norm', () => {
  const unitVector = (): Float32Array => { const v = new Float32Array(768); v[7] = 1; return v; };

  const spreadUnit = (): Float32Array => {
    const v = new Float32Array(768);
    const component = 1 / Math.sqrt(768);
    for (let i = 0; i < v.length; i += 1) v[i] = component;
    return v;
  };

  const scaled = (factor: number): Float32Array => {
    const v = spreadUnit();
    for (let i = 0; i < v.length; i += 1) v[i] = v[i]! * factor;
    return v;
  };

  const NORMALIZING = { normalize: true };
  const RAW = { normalize: false };

  test('CALIBRATION — a clean unit vector passes, and each single defect fails', () => {
    // Both shapes of a genuine unit vector: one-hot, and evenly spread. The second matters
    // because it exercises the accumulation path rather than a single squared 1.
    expect(vectorContractViolation([unitVector()], NORMALIZING)).toBeNull();
    expect(vectorContractViolation([spreadUnit()], NORMALIZING)).toBeNull();

    const nan = unitVector(); nan[0] = Number.NaN;
    expect(vectorContractViolation([nan], NORMALIZING)).toContain('not finite');

    const posInf = unitVector(); posInf[3] = Number.POSITIVE_INFINITY;
    expect(vectorContractViolation([posInf], NORMALIZING)).toContain('not finite');

    const negInf = unitVector(); negInf[3] = Number.NEGATIVE_INFINITY;
    expect(vectorContractViolation([negInf], NORMALIZING)).toContain('not finite');

    // Zero cannot be produced by normalization, and it is the shape a mis-strided or
    // truncated read most often yields.
    expect(vectorContractViolation([new Float32Array(768)], NORMALIZING)).toContain('L2 norm');

    expect(vectorContractViolation([new Float32Array(767)], NORMALIZING)).toContain('components');

    // The offending MEMBER is identified, so a batch failure is attributable rather than
    // merely reported.
    expect(vectorContractViolation([unitVector(), nan], NORMALIZING)).toContain('vector 1');

    // Content-free: no component value, and no vector, reaches the message (§9.1 item 10
    // puts vectors in the never-log set). The finiteness message names an INDEX only.
    expect(vectorContractViolation([nan], NORMALIZING)).toBe('vector 0: component 0 is not finite');
  });

  /**
   * **G-2's last row, discharged: the constant itself, and a bracket that does not move
   * with it.**
   *
   * The arm below this one tests the right behaviour and cannot detect a changed constant:
   * every one of its inputs is `L2_NORM_TOLERANCE × k`, so retuning the tolerance to `1e-1`
   * or `1e-6` rescales the inputs and the arm stays green. That is the "assertion whose
   * passing is not evidence of the property it names" shape, in its mildest costume — the
   * behaviour really is tested, but the *value* §13.3 publishes is not.
   *
   * So: the value is pinned literally, and the boundary is bracketed by literal factors.
   * `1.0009` deviates by 9e-4 and must be accepted; `1.0011` deviates by 1.1e-3 and must be
   * refused. Together they confine the tolerance to `(9e-4, 1.1e-3)` — a ±10% bracket, which
   * is as exact as a float32-normed vector permits: the docstring's own accumulation bound is
   * ~1.7e-6, fifty times smaller than the 1e-4 gap between the two factors, so neither arm
   * sits close enough to the edge for representation error to decide it.
   */
  test('L2_NORM_TOLERANCE is PINNED at 1e-3, and literal factors bracket it', () => {
    expect(L2_NORM_TOLERANCE).toBe(1e-3);

    // Inside, by a literal factor. Fails if the tolerance is tightened below 9e-4.
    expect(vectorContractViolation([scaled(1.0009)], NORMALIZING)).toBeNull();
    expect(vectorContractViolation([scaled(0.9991)], NORMALIZING)).toBeNull();

    // Outside, by a literal factor. Fails if the tolerance is loosened above 1.1e-3.
    expect(vectorContractViolation([scaled(1.0011)], NORMALIZING)).toContain('L2 norm');
    expect(vectorContractViolation([scaled(0.9989)], NORMALIZING)).toContain('L2 norm');
  });

  test('the L2 tolerance DISCRIMINATES at its boundary, in both directions', () => {
    // Inside the bound must PASS, or the check turns ordinary float32 rounding into an outage.
    expect(vectorContractViolation([scaled(1 + L2_NORM_TOLERANCE * 0.5)], NORMALIZING)).toBeNull();
    expect(vectorContractViolation([scaled(1 - L2_NORM_TOLERANCE * 0.5)], NORMALIZING)).toBeNull();

    // Outside must FAIL — and in BOTH directions. A one-sided check would admit a
    // systematically shrunken payload, which is exactly what a wrong dtype produces.
    expect(vectorContractViolation([scaled(1 + L2_NORM_TOLERANCE * 2)], NORMALIZING)).toContain('L2 norm');
    expect(vectorContractViolation([scaled(1 - L2_NORM_TOLERANCE * 2)], NORMALIZING)).toContain('L2 norm');
  });

  test('normalize:false checks finiteness ONLY — and the conditionality is real', () => {
    // Legitimate under a non-normalizing profile...
    expect(vectorContractViolation([scaled(4)], RAW)).toBeNull();
    expect(vectorContractViolation([new Float32Array(768)], RAW)).toBeNull();

    // ...and rejected under a normalizing one. This PAIR is what makes the conditionality
    // tested rather than incidental: without it, a future unconditional norm check would
    // still pass every arm above while silently breaking any non-normalizing profile.
    expect(vectorContractViolation([scaled(4)], NORMALIZING)).toContain('L2 norm');

    // Finiteness is not conditional on anything — no profile makes a NaN acceptable.
    const nan = unitVector(); nan[0] = Number.NaN;
    expect(vectorContractViolation([nan], RAW)).toContain('not finite');
  });

  test('END TO END — the client refuses a well-framed payload carrying a NaN', async () => {
    const server = await startWireServer('vec-nan');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    // **THE CONFUSABLE NEGATIVE COMES FIRST**, on the same server, the same connection and
    // the same client. Without it an all-null result below could be produced by anything —
    // a handshake failure, a refused profile, a broken fixture — and would be credited to
    // the value check purely because that is what the arm is named after.
    const good = await background.embedDocumentBatch(['a']);
    expect(allNull(good)).toBe(false);
    expect(events).toEqual([]);

    // The ONLY difference is one component of an otherwise correct payload: same frame, same
    // header, same count, same dimensions. `decodeVectorPayload` accepts it, so nothing but
    // the value check can reject it.
    server.corruptNext = 'nan';
    const bad = await background.embedDocumentBatch(['b']);

    expect(bad).toHaveLength(1);
    expect(allNull(bad)).toBe(true);

    // The request ARRIVED and was parsed server-side, so this is a rejection of a delivered
    // payload rather than a silent non-delivery (§13.5.2: a check that never ran is not a
    // negative result).
    expect(server.requests).toHaveLength(2);

    // §9.1 item 20: exactly one typed availability event for the failed call, none for the
    // successful one.
    expect(events).toHaveLength(1);

    await client.close();
  }, 30_000);

  test('END TO END — an all-zero payload is refused under a normalizing profile', async () => {
    const server = await startWireServer('vec-zero');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client } = makeClient(server.dir, seam);
    const { background } = createBrokerProviders(client, seam);

    server.corruptNext = 'zero';
    const out = await background.embedDocumentBatch(['a']);

      expect(allNull(out)).toBe(true);
      expect(server.requests).toHaveLength(1);
      expect(events).toHaveLength(1);
      await client.close();
    }, 30_000);
  });

/* ========================================================================= */
/* §4.6 — the correlatable rejection carries the ORIGINAL id (B1)            */
/* ========================================================================= */

/**
 * §4.6: *"The failure header carries the rejected request's original, re-validated
 * `requestId` whenever recoverable. If it is not recoverable, no failure header can
 * truthfully correlate the frame and the connection closes; **never synthesize an ID**."*
 *
 * **Before B1 nothing exercised `recoverRequestId` at all** — the only mention of it anywhere
 * under `tests/` was a sentence in `embedding-broker-supervisor-purity.test.ts`'s header
 * explaining which module it lives in. The single frame any test happened to build put
 * `requestId` last, which is the one shape under which the Stage-A pattern is correct, so the
 * defect was unreachable from the suite while being reachable from every real request.
 *
 * The shapes below are the four positions a `requestId` can occupy relative to the other
 * string data in a frame. They are not decoration: the Stage-A class `[\x20-\x7e]` admits `"`
 * and `\`, and `{1,64}` is greedy, so the defect's visibility depends entirely on what
 * follows the id — which is exactly what these vary.
 */
describe('CP-063 §4.6 — recoverRequestId returns the original id, or nothing', () => {
  /** The Stage-A pattern, quoted verbatim, so the calibration below is a real comparison. */
  const STAGE_A_PATTERN = /"requestId"\s*:\s*"([\x20-\x7e]{1,64})"/;
  const stageARecover = (text: string): string | null => {
    const m = STAGE_A_PATTERN.exec(text);
    return m === null ? null : m[1]!;
  };

  const ID = 'req-0001';
  const bytes = (s: string): Uint8Array => Buffer.from(s, 'utf8');

  /**
   * The four shapes. `corruptedByStageA` records what the OLD pattern did with each, and it
   * is asserted rather than described — a calibration claim nobody checked is how the
   * original defect survived.
   */
  const SHAPES: ReadonlyArray<{
    readonly name: string;
    readonly frame: string;
    readonly corruptedByStageA: boolean;
  }> = [
    {
      name: 'id FIRST — other string fields follow it',
      frame: `{"requestId":"${ID}","protocolVersion":1,"kind":"document"}`,
      corruptedByStageA: true,
    },
    {
      name: 'id LAST — the closing quote is the only quote left in range',
      frame: `{"protocolVersion":1,"kind":"document","requestId":"${ID}"}`,
      corruptedByStageA: false,
    },
    {
      name: 'id in the MIDDLE — the production shape',
      frame: `{"protocolVersion":1,"requestId":"${ID}","kind":"document","serviceClass":"foreground"}`,
      corruptedByStageA: true,
    },
    {
      name: 'id followed by a string field CONTAINING a quote',
      frame: `{"requestId":"${ID}","texts":["he said \\"hi\\" loudly"]}`,
      corruptedByStageA: true,
    },
  ];

  for (const shape of SHAPES) {
    test(`recovers the EXACT id — ${shape.name}`, () => {
      expect(recoverRequestId(bytes(shape.frame))).toBe(ID);
    });
  }

  test('CALIBRATION — the Stage-A pattern FAILS the same arms, on 3 of the 4 shapes', () => {
    // Without this the four arms above could be passing for any reason at all. It also
    // records the measured "correct on 2/4" as the specific shapes rather than as a count:
    // the id-last shape is genuinely correct under both patterns, which is precisely why the
    // suite stayed green.
    const stageA = SHAPES.map((s) => ({ name: s.name, got: stageARecover(s.frame) }));
    for (const [i, s] of SHAPES.entries()) {
      const got = stageA[i]!.got;
      if (s.corruptedByStageA) {
        expect(got).not.toBe(ID);
        // Not merely "different" — LONGER, because the greedy class ran through the closing
        // quote into the following JSON. That is the mechanism, not just the symptom.
        expect((got ?? '').length).toBeGreaterThan(ID.length);
      } else {
        expect(got).toBe(ID);
      }
    }
    // The defect is a majority of shapes, not an exotic corner.
    expect(stageA.filter((s) => s.got !== ID)).toHaveLength(3);
  });

  test('an id containing a BACKSLASH fails safe — null, never a truncated prefix', () => {
    // JSON-escaped as `\\`. §4.6 forbids synthesizing an id; a silently shortened one is a
    // WRONG correlation, which is worse than an uncorrelatable rejection. The contract has
    // exactly two outcomes, and this is the one that must be `null`.
    const frame = `{"requestId":"ab\\\\cd","kind":"document"}`;
    const got = recoverRequestId(bytes(frame));
    expect(got).toBeNull();
    // CONFUSABLE NEGATIVE: it must not have recovered the prefix `ab`.
    expect(got).not.toBe('ab');
  });

  test('the §4.5 bound is re-validated — 64 recovers, 65 does not', () => {
    const at = 'x'.repeat(64);
    const over = 'x'.repeat(65);
    expect(recoverRequestId(bytes(`{"requestId":"${at}","k":1}`))).toBe(at);
    // The bound is enforced at BOTH ends of the pattern; an over-length id must not recover
    // as a 64-character truncation of itself.
    const got = recoverRequestId(bytes(`{"requestId":"${over}","k":1}`));
    expect(got).toBeNull();
    expect(got).not.toBe(at);
  });

  test('an absent or unquoted requestId recovers nothing', () => {
    expect(recoverRequestId(bytes('{"kind":"document"}'))).toBeNull();
    expect(recoverRequestId(bytes('{"requestId":12345}'))).toBeNull();
    expect(recoverRequestId(bytes('not json at all'))).toBeNull();
  });

  /**
   * The property the recovery exists for: a rejection the caller can correlate, so its
   * waiter SETTLES instead of hanging to its deadline.
   *
   * The server here does exactly what §4.6 specifies for a frame that failed strict parsing:
   * recover the id, and answer `invalid_request` against it. The arm is run twice over the
   * same path with only the recovery function swapped, so the two outcomes are attributable
   * to the recovery and to nothing else.
   */
  async function runCorrelationArm(
    name: string,
    recover: (text: string) => string | null,
  ): Promise<{ settled: boolean; answeredWith: string | null; trueId: string | null }> {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const token = generateToken();
    writeToken(dir, token);
    const endpoint = freshEndpointName(dir);
    writeEndpoint(dir, endpoint);

    let answeredWith: string | null = null;
    // The id the client ACTUALLY sent, read with the fixed recovery — which the unit arms
    // above establish independently on all four shapes, so using it here is not circular.
    // Capturing it is what lets the negative arm assert "not the id that was sent" rather
    // than guessing at a length.
    let trueId: string | null = null;
    const server = createServer((socket) => {
      const reader = new FrameReader('request');
      let nonceC: string | null = null;
      let nonceS: string | null = null;
      let admitted = false;
      socket.on('data', (chunk) => {
        reader.push(Buffer.from(chunk));
        for (;;) {
          const frame = reader.next();
          if (frame === null) break;
          if (!admitted && nonceC === null) {
            const hello = parseHandshakeClientHello(frame.json);
            if (!hello.ok) { socket.destroy(); return; }
            nonceC = hello.value.nonce_c;
            nonceS = generateNonce();
            socket.write(encodeResponseFrame(encodeHandshakeServerProof(
              nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS))));
            continue;
          }
          if (!admitted) {
            const proof = parseHandshakeClientProof(frame.json);
            if (!proof.ok
              || !verifyProof(token, PROOF_DOMAIN_CLIENT, nonceC!, nonceS!, proof.value.proof_c)) {
              socket.destroy();
              return;
            }
            admitted = true;
            socket.write(encodeResponseFrame(encodeHealthObject({
              protocolVersion: PROTOCOL_VERSION,
              buildIdentity: 'sams-test',
              workerGeneration: GENERATION,
              state: 'ready',
              singletonScope: null,
              executionProfile: PROFILE,
              runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
            })));
            continue;
          }
          // Treat every admitted request as one that failed strict parsing, and answer it
          // the way §4.6 requires. The real id IS present in the frame — the only question
          // is whether the recovery returns it.
          trueId = recoverRequestId(Buffer.from(frame.json, 'utf8'));
          const recovered = recover(frame.json);
          answeredWith = recovered;
          if (recovered === null) continue; // not correlatable: §4.6 closes; here, stay silent
          socket.write(encodeResponseFrame(
            encodeFailureHeader(recovered, GENERATION, 'invalid_request')));
        }
      });
      socket.on('error', () => { /* the client may drop first */ });
    });
    openServers.push(server);
    await new Promise<void>((resolve) => { server.listen(endpoint, () => { resolve(); }); });

    const seam = new AvailabilitySeam();
    const { client } = makeClient(dir, seam);
    // A SHORT budget: the confusable negative is a waiter that does not settle, and the arm
    // must distinguish "settled" from "eventually timed out" without waiting a real deadline.
    const settled = await Promise.race([
      client.embed({ kind: 'document', texts: ['x'], serviceClass: 'foreground' })
        .then(() => true).catch(() => true),
      new Promise<boolean>((r) => { setTimeout(() => { r(false); }, 3_000); }),
    ]);
    await client.close();
    return { settled, answeredWith, trueId };
  }

  test('the caller\'s waiter SETTLES on a correlatable rejection', async () => {
    const { settled, answeredWith, trueId } = await runCorrelationArm(
      'correl-fixed', (t) => recoverRequestId(Buffer.from(t, 'utf8')));
    expect(settled).toBe(true);
    // The server echoed EXACTLY the id the client sent, which is what made the match
    // possible. `BrokerClient` generates the id, so this compares against what was observed
    // on the wire rather than against a literal.
    expect(trueId).not.toBeNull();
    expect(answeredWith).toBe(trueId);
  }, 20_000);

  test('CONFUSABLE NEGATIVE — the Stage-A recovery corrupts the id and the waiter HANGS', async () => {
    const { settled, answeredWith, trueId } = await runCorrelationArm('correl-stagea', stageARecover);
    // The measured production failure, reproduced through the real client: a corrupted id,
    // a rejection the client cannot match to any outstanding request, and a call that never
    // settles. Same server, same path, same frame — only the recovery differs.
    expect(trueId).not.toBeNull();
    expect(answeredWith).not.toBeNull();
    expect(answeredWith).not.toBe(trueId);
    // LONGER than what was sent: the greedy class ran through the closing quote. It cannot
    // exceed 64 — the pattern's own `{1,64}` bounds it — which is why the corruption is
    // invisible to a bound check and had to be caught by comparing against the true id.
    expect(answeredWith!.length).toBeGreaterThan(trueId!.length);
    expect(answeredWith!.length).toBeLessThanOrEqual(64);
    expect(settled).toBe(false);
  }, 20_000);
});
