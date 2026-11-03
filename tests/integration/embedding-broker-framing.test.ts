/**
 * CP-063 Stage A — framing discipline (§9.1 item 4; §4.6, §4.8a).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3).
 *
 * ## Coverage, stated precisely
 *
 * §7.2a maps this file to §9.1 items **4 and 5**. Item 4 is now covered in full:
 *
 *   - **Framing clauses** — partial reads, coalescing, trailing bytes, truncated frame at
 *     close, oversize prefix rejected without allocation, both caps — below.
 *   - **`requestId` clauses** — non-reuse within a connection, and discarding a late
 *     response for a retired ID — were deferred with `protocol.ts` at step 3 because the
 *     health handshake changes with the §4.3 mechanism-2 replacement. `protocol.ts` exists
 *     as of step 4, so they are **discharged here**, alongside the strict-parsing and bounds
 *     rules of §4.5 that the same module owns.
 *
 * **Item 5 (supervisor↔worker transport)** remains in
 * `embedding-broker-transport.test.ts` — it needs a real child process, not a buffer.
 *
 * Framing and protocol parsing are pure logic, so these tests are platform-independent.
 */

import { describe, expect, test } from 'bun:test';

import {
  FAILURE_FRAME_MAX_BYTES,
  FrameReader,
  FramingError,
  LENGTH_PREFIX_BYTES,
  MAX_ITEM_COUNT,
  REQUEST_FRAME_MAX_BYTES,
  RESPONSE_FRAME_MAX_BYTES,
  RESPONSE_HEADER_MAX_BYTES,
  VECTOR_DIMENSIONS,
  encodeRequestFrame,
  encodeResponseFrame,
  writeFrame,
  type ByteSink,
} from '../../src/embedding/broker/framing.js';
import {
  ConnectionRequestIds,
  MAX_BUDGET_MS,
  MAX_TEXT_CHARS,
  MIN_BUDGET_MS,
  NONCE_HEX_CHARS,
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROOF_HEX_CHARS,
  PROTOCOL_VERSION,
  TOKEN_BYTES,
  bytesToHex,
  computeProof,
  decodeUtf8Strict,
  decodeVectorPayload,
  encodeEmbeddingRequest,
  encodeFailureHeader,
  encodeHandshakeClientHello,
  encodeHandshakeClientProof,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSuccessHeader,
  encodeVectorPayload,
  encodeWorkerRelease,
  findDuplicateTopLevelKey,
  generateNonce,
  generateToken,
  parseEmbeddingRequest,
  parseEmbeddingRequestBytes,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  parseHandshakeServerProof,
  parseHealthObject,
  parseResponseHeader,
  parseWorkerRelease,
  proofInputBytes,
  sanitizeToCodePointBoundaries,
  verifyProof,
  type EmbeddingRequest,
  type HealthObject,
} from '../../src/embedding/broker/protocol.js';
import {
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  buildComparedCore,
} from '../../src/embedding/broker/execution-profile.js';

const prefixOnly = (declared: number): Buffer => {
  const b = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES);
  b.writeUInt32LE(declared, 0);
  return b;
};

describe('CP-063 §4.6 — frame bounds are the exact numbers the CP states', () => {
  test('caps reproduce §4.6 arithmetic', () => {
    expect(REQUEST_FRAME_MAX_BYTES).toBe(2_097_152);
    expect(RESPONSE_HEADER_MAX_BYTES).toBe(8_192);
    // CP108 shared ceiling: 4 + 8,192 + 128 × 1,024 × 4; v2 parsing remains 768-specific.
    expect(RESPONSE_FRAME_MAX_BYTES).toBe(532_484);
    // 4 + 8,192
    expect(FAILURE_FRAME_MAX_BYTES).toBe(8_196);
    expect(MAX_ITEM_COUNT * VECTOR_DIMENSIONS * 4).toBe(393_216);
  });
});

describe('CP-063 §4.6 — stream discipline', () => {
  test('round-trips a request frame', () => {
    const r = new FrameReader('request');
    r.push(encodeRequestFrame('{"a":1}'));
    const f = r.next();
    expect(f?.json).toBe('{"a":1}');
    expect(r.pendingBytes).toBe(0);
  });

  test('partial reads: never parses a partial frame, byte at a time', () => {
    const frame = encodeRequestFrame('{"hello":"world"}');
    const r = new FrameReader('request');
    for (let i = 0; i < frame.byteLength - 1; i++) {
      r.push(frame.subarray(i, i + 1));
      // Control: every prefix shorter than the whole frame must yield nothing.
      expect(r.next()).toBeNull();
    }
    r.push(frame.subarray(frame.byteLength - 1));
    expect(r.next()?.json).toBe('{"hello":"world"}');
  });

  test('coalesced frames: several writes arriving in one read all decode', () => {
    const r = new FrameReader('request');
    r.push(Buffer.concat([encodeRequestFrame('{"n":1}'), encodeRequestFrame('{"n":2}'), encodeRequestFrame('{"n":3}')]));
    expect(r.drain().map((f) => f.json)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
    expect(r.pendingBytes).toBe(0);
  });

  test('trailing bytes are retained as the head of the next frame, never discarded', () => {
    const first = encodeRequestFrame('{"n":1}');
    const second = encodeRequestFrame('{"n":2}');
    const r = new FrameReader('request');
    // One complete frame plus three bytes of the next.
    r.push(Buffer.concat([first, second.subarray(0, 3)]));
    expect(r.next()?.json).toBe('{"n":1}');
    expect(r.next()).toBeNull();
    expect(r.pendingBytes).toBe(3); // retained, not dropped
    r.push(second.subarray(3));
    expect(r.next()?.json).toBe('{"n":2}');
  });

  test('truncated frame at peer close is an error, never a short valid frame', () => {
    const frame = encodeRequestFrame('{"n":1}');
    const r = new FrameReader('request');
    r.push(frame.subarray(0, frame.byteLength - 2));
    expect(r.next()).toBeNull();
    let err: unknown;
    try { r.end(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FramingError);
    expect((err as FramingError).reason).toBe('truncated_at_close');
  });

  test('a clean close with an empty buffer is not an error (control)', () => {
    const r = new FrameReader('request');
    r.push(encodeRequestFrame('{"n":1}'));
    r.next();
    expect(() => { r.end(); }).not.toThrow();
  });
});

describe('CP-063 §4.6 — oversize prefix rejected WITHOUT allocation', () => {
  /**
   * The discriminating pair. Both arms supply **only the 4-byte prefix**, so the reader
   * has no frame body at all:
   *
   *   - at the cap  → returns null (it is waiting for bytes, which is correct)
   *   - one over    → throws IMMEDIATELY
   *
   * That asymmetry is what proves the guard is on the prefix rather than on the body. An
   * "allocate then validate" implementation would allocate the declared size before it
   * could compare anything, and an implementation that merely waited for the declared
   * bytes would return null on both arms — so this pair discriminates against both
   * failure modes, which a single over-cap assertion would not.
   */
  test('request: exactly at the cap is accepted; one byte over is refused on the prefix alone', () => {
    const atCap = REQUEST_FRAME_MAX_BYTES - LENGTH_PREFIX_BYTES;

    const ok = new FrameReader('request');
    ok.push(prefixOnly(atCap));
    expect(ok.next()).toBeNull(); // accepted: waiting for the body

    const over = new FrameReader('request');
    over.push(prefixOnly(atCap + 1));
    let err: unknown;
    try { over.next(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FramingError);
    expect((err as FramingError).reason).toBe('oversize_prefix');
  });

  test('response header: at the cap accepted; one over refused', () => {
    const ok = new FrameReader('response');
    ok.push(prefixOnly(RESPONSE_HEADER_MAX_BYTES));
    expect(ok.next()).toBeNull();

    const over = new FrameReader('response');
    over.push(prefixOnly(RESPONSE_HEADER_MAX_BYTES + 1));
    expect(() => over.next()).toThrow(FramingError);
  });

  test('a 4 GiB declaration is refused from four bytes, allocating nothing', () => {
    const r = new FrameReader('request');
    r.push(prefixOnly(0xffff_ffff));
    let err: unknown;
    try { r.next(); } catch (e) { err = e; }
    expect((err as FramingError).reason).toBe('oversize_prefix');
  });

  test('encoders refuse to emit an over-cap frame', () => {
    expect(() => encodeRequestFrame('x'.repeat(REQUEST_FRAME_MAX_BYTES))).toThrow(FramingError);
    expect(() => encodeResponseFrame('x'.repeat(RESPONSE_HEADER_MAX_BYTES + 1))).toThrow(FramingError);
  });
});

describe('CP-063 §4.6 — response frames and derivable payload length', () => {
  const header = (o: Record<string, unknown>): string => JSON.stringify(o);

  test('failure frame is header-only and carries no payload', () => {
    const f = encodeResponseFrame(header({ protocolVersion: '1', requestId: 'r1', workerGeneration: null, status: 'error', reason: 'model_unavailable' }));
    const r = new FrameReader('response');
    r.push(f);
    const decoded = r.next();
    expect(decoded).not.toBeNull();
    expect(decoded?.payload).toBeUndefined();
    expect(JSON.parse(decoded!.json).reason).toBe('model_unavailable');
  });

  test('success frame payload length is derived from the header and copied out', () => {
    const itemCount = 2;
    const payload = new Uint8Array(itemCount * VECTOR_DIMENSIONS * 4);
    new DataView(payload.buffer).setFloat32(0, 1.5, true);
    const f = encodeResponseFrame(header({ status: 'ok', itemCount, dimensions: VECTOR_DIMENSIONS }), payload);

    const r = new FrameReader('response');
    // Split across the header/payload boundary to exercise derivation under partial reads.
    r.push(f.subarray(0, 10));
    expect(r.next()).toBeNull();
    r.push(f.subarray(10));
    const decoded = r.next();
    expect(decoded?.payload?.byteLength).toBe(itemCount * VECTOR_DIMENSIONS * 4);
    expect(new DataView(decoded!.payload!.buffer, decoded!.payload!.byteOffset).getFloat32(0, true)).toBe(1.5);
    expect(r.pendingBytes).toBe(0);
  });

  test('coalesced success frames decode without desynchronising', () => {
    const payload = new Uint8Array(1 * VECTOR_DIMENSIONS * 4);
    const one = encodeResponseFrame(header({ status: 'ok', itemCount: 1, dimensions: VECTOR_DIMENSIONS }), payload);
    const r = new FrameReader('response');
    r.push(Buffer.concat([one, one]));
    const frames = r.drain();
    expect(frames.length).toBe(2);
    expect(frames.every((f) => f.payload?.byteLength === VECTOR_DIMENSIONS * 4)).toBe(true);
  });

  test('header claiming out-of-range itemCount or dimensions is a bounds error', () => {
    const bad = (o: Record<string, unknown>): (() => unknown) => {
      const r = new FrameReader('response');
      r.push(encodeResponseFrame(header(o)));
      return () => r.next();
    };
    expect(bad({ status: 'ok', itemCount: MAX_ITEM_COUNT + 1, dimensions: VECTOR_DIMENSIONS })).toThrow(FramingError);
    expect(bad({ status: 'ok', itemCount: 1, dimensions: 1025 })).toThrow(FramingError);
    expect(bad({ status: 'ok', itemCount: -1, dimensions: VECTOR_DIMENSIONS })).toThrow(FramingError);
    expect(bad({ status: 'ok', itemCount: 1.5, dimensions: VECTOR_DIMENSIONS })).toThrow(FramingError);
    // Control: a well-formed header at the maxima is accepted, so the guard is not
    // rejecting everything.
    const okReader = new FrameReader('response');
    okReader.push(encodeResponseFrame(header({ status: 'ok', itemCount: MAX_ITEM_COUNT, dimensions: VECTOR_DIMENSIONS }), new Uint8Array(MAX_ITEM_COUNT * VECTOR_DIMENSIONS * 4)));
    expect(okReader.next()?.payload?.byteLength).toBe(MAX_ITEM_COUNT * VECTOR_DIMENSIONS * 4);
  });

  test('a header that is not valid JSON, or not an object, is malformed', () => {
    const notJson = new FrameReader('response');
    notJson.push(encodeResponseFrame('{not json'));
    expect(() => notJson.next()).toThrow(FramingError);

    const notObject = new FrameReader('response');
    notObject.push(encodeResponseFrame('42'));
    let err: unknown;
    try { notObject.next(); } catch (e) { err = e; }
    expect((err as FramingError).reason).toBe('malformed_header');
  });
});

describe('CP-063 §4.6 — write settlement and connection-fatal partial write', () => {
  const sink = (behaviour: 'accept' | 'drain' | 'stall'): ByteSink & { drainNow: () => void } => {
    let drainListener: (() => void) | null = null;
    return {
      write: () => behaviour === 'accept',
      once(_e: 'drain', l: () => void) { drainListener = l; return this; },
      drainNow: () => drainListener?.(),
    };
  };

  test('an accepted write settles immediately', async () => {
    await expect(writeFrame(sink('accept'), encodeRequestFrame('{}'))).resolves.toBeUndefined();
  });

  test('a backpressured write settles on drain', async () => {
    const s = sink('drain');
    const p = writeFrame(s, encodeRequestFrame('{}'), 5_000);
    s.drainNow();
    await expect(p).resolves.toBeUndefined();
  });

  test('a write that never drains is connection-fatal, not silently abandoned', async () => {
    const s = sink('stall');
    let err: unknown;
    try { await writeFrame(s, encodeRequestFrame('{}'), 50); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FramingError);
    expect((err as FramingError).reason).toBe('partial_write');
  });

  test('writing to an already-destroyed sink is refused rather than half-written', async () => {
    const destroyed: ByteSink = { write: () => true, once() { return this; }, destroyed: true };
    let err: unknown;
    try { await writeFrame(destroyed, encodeRequestFrame('{}')); } catch (e) { err = e; }
    expect((err as FramingError).reason).toBe('partial_write');
  });
});

/* ========================================================================= */
/* protocol.ts — §9.1 item 4's requestId clauses, and §4.5/§4.6 semantics     */
/* ========================================================================= */

const PROFILE = buildComparedCore({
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
  sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
});

const request = (over: Partial<EmbeddingRequest> = {}): EmbeddingRequest => ({
  protocolVersion: PROTOCOL_VERSION,
  requestId: 'r1',
  executionProfile: PROFILE,
  kind: 'document',
  serviceClass: 'foreground',
  remainingBudgetMs: 2_000,
  texts: ['alpha'],
  ...over,
});

const GEN = 'a'.repeat(32);

describe('CP-063 §9.1 item 4 — requestId is never reused for the lifetime of the connection', () => {
  test('an id used once cannot be registered again, and retirement is permanent', () => {
    const ids = new ConnectionRequestIds();
    expect(ids.register('r1')).toBe(true);
    // §4.5's rule is lifetime-of-connection, not merely unique-among-outstanding, so
    // completing or retiring an id must NOT make it available again.
    expect(ids.register('r1')).toBe(false);
    ids.retire('r1');
    expect(ids.register('r1')).toBe(false);

    // CONTROL: a different id is still accepted, so the registry is not simply refusing
    // everything after the first registration.
    expect(ids.register('r2')).toBe(true);
  });

  test('a late response for a RETIRED id is discarded; a live one is not', () => {
    const ids = new ConnectionRequestIds();
    ids.register('live');
    ids.register('dead');
    ids.retire('dead');

    expect(ids.shouldDiscardResponse('dead')).toBe(true);
    // CONFUSABLE NEGATIVE: without this arm the discard rule would pass on an
    // implementation that discarded every response.
    expect(ids.shouldDiscardResponse('live')).toBe(false);
    // An id this connection never issued belongs to no request it ever made.
    expect(ids.shouldDiscardResponse('never-issued')).toBe(true);

    expect(ids.issuedCount).toBe(2);
    expect(ids.retiredCount).toBe(1);
  });
});

describe('CP-063 §4.5 — strict request parsing', () => {
  test('a well-formed request round-trips', () => {
    const parsed = parseEmbeddingRequest(encodeEmbeddingRequest(request()));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.requestId).toBe('r1');
      expect(parsed.value.kind).toBe('document');
      expect(parsed.value.texts).toEqual(['alpha']);
    }
  });

  test('DUPLICATE fields are rejected — JSON.parse alone would silently keep the last', () => {
    // The hazard is concrete: `JSON.parse` returns kind='document_batch' here with no error,
    // so a parser built on it would act on a field the peer also declared otherwise.
    const dup = '{"protocolVersion":"1.0","requestId":"r1","kind":"document","kind":"document_batch",'
      + `"serviceClass":"foreground","remainingBudgetMs":2000,"texts":["a"],"executionProfile":${JSON.stringify(PROFILE)}}`;
    expect((JSON.parse(dup) as { kind: string }).kind).toBe('document_batch'); // the silent behaviour
    const parsed = parseEmbeddingRequest(dup);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain('duplicate field');
  });

  test('unknown and missing fields are both rejected', () => {
    const withUnknown = JSON.parse(encodeEmbeddingRequest(request())) as Record<string, unknown>;
    withUnknown.projectId = 'nope';
    const a = parseEmbeddingRequest(JSON.stringify(withUnknown));
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.detail).toContain('unknown field');

    const withMissing = JSON.parse(encodeEmbeddingRequest(request())) as Record<string, unknown>;
    delete withMissing.serviceClass;
    const b = parseEmbeddingRequest(JSON.stringify(withMissing));
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.detail).toContain('missing field');
  });

  test('protocolVersion must match exactly (DD-16: no minor negotiation)', () => {
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ protocolVersion: '1.1' }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ protocolVersion: '1.0' }))).ok).toBe(true);
  });

  test('requestId bounds: 1-64 printable ASCII, with both edges accepted', () => {
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ requestId: 'x' }))).ok).toBe(true);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ requestId: 'x'.repeat(64) }))).ok).toBe(true);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ requestId: '' }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ requestId: 'x'.repeat(65) }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ requestId: 'café' }))).ok).toBe(false);
  });

  test('kind and texts.length must agree', () => {
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'query', texts: ['a', 'b'] }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'document', texts: [] }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'document_batch', texts: [] }))).ok).toBe(false);
    // Both edges of the batch range.
    const many = (n: number): string[] => Array.from({ length: n }, () => 'a');
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'document_batch', texts: many(MAX_ITEM_COUNT) }))).ok).toBe(true);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'document_batch', texts: many(MAX_ITEM_COUNT + 1) }))).ok).toBe(false);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ kind: 'document_batch', texts: many(1) }))).ok).toBe(true);
  });

  test('text length is bounded in UTF-16 code units, at exactly 2048', () => {
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ texts: ['a'.repeat(MAX_TEXT_CHARS)] }))).ok).toBe(true);
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ texts: ['a'.repeat(MAX_TEXT_CHARS + 1)] }))).ok).toBe(false);
  });

  test('remainingBudgetMs must be an integer in [1, 120000]', () => {
    // **The ceiling was raised 60,000 -> 120,000 at Stage B** (§4.5, pinned-provisional until
    // Phase D). B5 measured a full 128 x 2,048-character CPU/q8 batch needing ~38 s median and
    // the worst repeat 41.5 s, whose 1.5x margin (62,197 ms) the old field could not express
    // at all. See `protocol.ts`'s MAX_BUDGET_MS for the decision.
    //
    // Written against the exported bounds rather than literals so the pair tracks the constant
    // — with the constant itself pinned once, below, so "tracks it" cannot mean "asserts
    // nothing".
    for (const v of [MIN_BUDGET_MS, MAX_BUDGET_MS]) {
      expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ remainingBudgetMs: v }))).ok).toBe(true);
    }
    for (const v of [MIN_BUDGET_MS - 1, -1, MAX_BUDGET_MS + 1, 1.5]) {
      expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ remainingBudgetMs: v }))).ok).toBe(false);
    }
    expect(MAX_BUDGET_MS).toBe(120_000);
    expect(MIN_BUDGET_MS).toBe(1);

    // **CONFUSABLE NEGATIVE — the one value that discriminates the two versions of the
    // bound.** 60,001 is refused by the pre-change parser and accepted by this one, so this
    // arm cannot pass against both. Every other value above is accepted or refused either way.
    expect(parseEmbeddingRequest(encodeEmbeddingRequest(request({ remainingBudgetMs: 60_001 }))).ok)
      .toBe(true);

    // The rejection message reports the bound it enforces, so a raise cannot leave a stale
    // number on a wire-visible string. Its SHAPE is the contract; the numbers track.
    const refused = parseEmbeddingRequest(
      encodeEmbeddingRequest(request({ remainingBudgetMs: MAX_BUDGET_MS + 1 })));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.detail).toBe('remainingBudgetMs must be an integer in [1, 120000]');
  });

  test('executionProfile must carry exactly the compared-core key set', () => {
    const short = JSON.parse(encodeEmbeddingRequest(request())) as Record<string, unknown>;
    delete (short.executionProfile as Record<string, unknown>).pooling;
    expect(parseEmbeddingRequest(JSON.stringify(short)).ok).toBe(false);
  });

  test('MALFORMED UTF-8 is rejected on the bytes path, where it is still decidable', () => {
    const valid = Buffer.from(encodeEmbeddingRequest(request({ texts: ['café ☕'] })), 'utf8');
    expect(parseEmbeddingRequestBytes(valid).ok).toBe(true);   // control: multibyte is fine

    // A bare continuation byte is not valid UTF-8 anywhere.
    const bad = Buffer.concat([valid.subarray(0, 10), Buffer.from([0x80]), valid.subarray(10)]);
    const parsed = parseEmbeddingRequestBytes(bad);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain('utf-8');

    // And the reason the bytes path exists at all: the lossy decode hides the fault.
    expect(decodeUtf8Strict(Buffer.from([0x80])).ok).toBe(false);
    expect(Buffer.from([0x80]).toString('utf8')).toBe('\uFFFD');
  });
});

describe('CP-063 §4.5 — duplicate-key scanning does not over-fire', () => {
  test('detects a genuine top-level duplicate', () => {
    expect(findDuplicateTopLevelKey('{"a":1,"b":2,"a":3}')).toBe('a');
  });

  test('a colon inside a STRING VALUE is not mistaken for a key separator', () => {
    expect(findDuplicateTopLevelKey('{"a":"x\\":\\"y","b":2}')).toBeNull();
    expect(findDuplicateTopLevelKey('{"a":"a","b":"a"}')).toBeNull();
  });

  test('repeated keys NESTED below the top level are out of scope by depth', () => {
    expect(findDuplicateTopLevelKey('{"a":{"z":1,"z":2}}')).toBeNull();
    expect(findDuplicateTopLevelKey('{"texts":["a","a"]}')).toBeNull();
  });
});

describe('CP-063 §4.6 — response headers', () => {
  test('success header round-trips and echoes the generation', () => {
    const parsed = parseResponseHeader(encodeSuccessHeader('r1', GEN, 4));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.status === 'ok') {
      expect(parsed.value.itemCount).toBe(4);
      expect(parsed.value.dimensions).toBe(VECTOR_DIMENSIONS);
      expect(parsed.value.workerGeneration).toBe(GEN);
    }
  });

  test('EVERY §4.6 reason parses, including model_unavailable, and an invented one does not', () => {
    for (const reason of ['unavailable', 'profile_mismatch', 'invalid_request', 'queue_full', 'timeout', 'worker_failed', 'model_unavailable'] as const) {
      const p = parseResponseHeader(encodeFailureHeader('r1', GEN, reason));
      expect(p.ok).toBe(true);
      if (p.ok && p.value.status === 'error') expect(p.value.reason).toBe(reason);
    }
    expect(parseResponseHeader('{"protocolVersion":"1.0","requestId":"r1","workerGeneration":null,"status":"error","reason":"made_up"}').ok).toBe(false);
  });

  test('workerGeneration is echoed on FAILURE too, and null is legal before any worker started', () => {
    // §4.6 resolved a self-contradiction in favour of echoing it: worker_failed is exactly
    // when a client most needs to know which generation died.
    const p = parseResponseHeader(encodeFailureHeader('r1', null, 'worker_failed'));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.value.workerGeneration).toBeNull();
    // A malformed generation is refused rather than passed through.
    expect(parseResponseHeader('{"protocolVersion":"1.0","requestId":"r1","workerGeneration":"NOTHEX","status":"error","reason":"timeout"}').ok).toBe(false);
  });

  test('a status that is neither ok nor error, and a wrong dimensions, are refused', () => {
    expect(parseResponseHeader('{"protocolVersion":"1.0","requestId":"r","workerGeneration":null,"status":"partial"}').ok).toBe(false);
    expect(parseResponseHeader(`{"protocolVersion":"1.0","requestId":"r","workerGeneration":null,"status":"ok","itemCount":1,"dimensions":384}`).ok).toBe(false);
  });
});

describe('CP-063 §4.6 — Float32 payload is bitwise and alignment-safe', () => {
  const vec = (fill: (i: number) => number): Float32Array => {
    const v = new Float32Array(VECTOR_DIMENSIONS);
    for (let i = 0; i < VECTOR_DIMENSIONS; i += 1) v[i] = fill(i);
    return v;
  };

  test('round-trips vectors byte-for-byte', () => {
    const a = vec((i) => Math.sin(i) / 3);
    const b = vec((i) => -Math.cos(i) / 7);
    const payload = encodeVectorPayload([a, b]);
    expect(payload.byteLength).toBe(2 * VECTOR_DIMENSIONS * 4);

    const decoded = decodeVectorPayload(payload, 2, VECTOR_DIMENSIONS);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    // Compared on the raw Uint32 view — `===` on floats silently passes any NaN for any
    // other, which is precisely the corruption this bar exists to catch.
    const bits = (f: Float32Array): number[] => Array.from(new Uint32Array(f.buffer, f.byteOffset, f.length));
    expect(bits(decoded.value[0]!)).toEqual(bits(a));
    expect(bits(decoded.value[1]!)).toEqual(bits(b));
  });

  test('an UNALIGNED payload offset decodes correctly — no typed-array alignment assumption', () => {
    // A real frame's payload starts after a JSON header of peer-chosen length, so a 4-byte
    // boundary is never guaranteed. A `new Float32Array(buf, offset)` view would throw here.
    const a = vec((i) => i / 1000);
    const payload = encodeVectorPayload([a]);
    const shifted = Buffer.alloc(payload.byteLength + 3);
    shifted.set(payload, 3);
    const unaligned = shifted.subarray(3);
    expect(unaligned.byteOffset % 4).not.toBe(0);

    const decoded = decodeVectorPayload(unaligned, 1, VECTOR_DIMENSIONS);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(Array.from(decoded.value[0]!)).toEqual(Array.from(a));
    }
  });

  test('a payload of the wrong length is refused rather than partially decoded', () => {
    const a = vec(() => 1);
    const payload = encodeVectorPayload([a]);
    expect(decodeVectorPayload(payload, 2, VECTOR_DIMENSIONS).ok).toBe(false);
    expect(decodeVectorPayload(payload.subarray(0, payload.byteLength - 4), 1, VECTOR_DIMENSIONS).ok).toBe(false);
  });
});

describe('CP-063 §4.5 — lone surrogates survive the wire, so the A1 path need not sanitize', () => {
  test('JSON round-trip preserves lone surrogates exactly', () => {
    // The corpus carries these deliberately (doc-lone-high, doc-lone-low, doc-split-pair),
    // and A1 compares bitwise against an oracle that passed RAW text to the provider — so
    // the transport must not alter them. `JSON.stringify` emits \udXXX escapes (well-formed
    // JSON.stringify, ES2019), which is why no sanitizing is needed.
    const lone = `alpha \uD83D bravo \uDE00 charlie`;
    const wire = encodeEmbeddingRequest(request({ texts: [lone] }));
    expect(wire).toContain('\\ud83d');
    const parsed = parseEmbeddingRequest(wire);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.texts[0]).toBe(lone);
      expect(Array.from(parsed.value.texts[0]!).length).toBe(Array.from(lone).length);
    }
  });

  test('the sanitizer exists and is correct, but drops content — which is why A1 does not use it', () => {
    expect(sanitizeToCodePointBoundaries('a\uD83Db')).toBe('ab');
    expect(sanitizeToCodePointBoundaries('a\uDE00b')).toBe('ab');
    // CONTROL: a well-formed astral pair must be preserved intact.
    expect(sanitizeToCodePointBoundaries('a\u{1F600}b')).toBe('a\u{1F600}b');
  });
});

/* ========================================================================= */
/* §4.4 possession-proof handshake — schema and canonical bytes              */
/* ========================================================================= */

/** The same FIXED PUBLISHED TEST VECTORS the evidence harness records. Not a real `T`. */
const NONCE_C = '000102030405060708090a0b0c0d0e0f';
const NONCE_S = '101112131415161718191a1b1c1d1e1f';
const T = new Uint8Array(Array.from({ length: TOKEN_BYTES }, (_, i) => i));

describe('CP-063 §4.4 — canonical HMAC input bytes, PINNED-PROVISIONAL', () => {
  test('the exact bytes are pinned here, so changing the encoding breaks a test', () => {
    // Recorded in the Stage-A evidence report. "Pinned" has to mean something operationally:
    // without this assertion the canonical bytes could drift and only a live handshake with a
    // peer built from the other revision would notice.
    expect(bytesToHex(proofInputBytes(PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S))).toBe(
      '0600000073657276657210000000000102030405060708090a0b0c0d0e0f'
      + '10000000101112131415161718191a1b1c1d1e1f',
    );
    expect(bytesToHex(proofInputBytes(PROOF_DOMAIN_CLIENT, NONCE_C, NONCE_S))).toBe(
      '06000000636c69656e7410000000000102030405060708090a0b0c0d0e0f'
      + '10000000101112131415161718191a1b1c1d1e1f',
    );
  });

  test('the nonces enter as their 16 RAW bytes, not as their 32 hex characters', () => {
    // The single most consequential clause in §4.4's encoding, and the one both sides would
    // agree on if it were implemented wrongly — the MAC would verify against itself while the
    // recorded canonical bytes were false. 4 + 6 + 4 + 16 + 4 + 16 = 50.
    const input = proofInputBytes(PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S);
    expect(input.length).toBe(50);
    const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
    expect(view.getUint32(0, true)).toBe(6);    // LP("server")
    expect(view.getUint32(10, true)).toBe(16);  // LP(nonce_c) — 16, never 32
    expect(view.getUint32(30, true)).toBe(16);  // LP(nonce_s)
  });

  test('no generation enters either MAC — §4.4, and §3.5 permits no third identity', () => {
    // proofInputBytes takes no generation parameter at all, so this is structural. The test
    // states the property so a later signature change is a deliberate act, not a slip.
    expect(proofInputBytes.length).toBe(3);
  });

  test('a malformed nonce is rejected before it can reach the MAC', () => {
    for (const bad of ['', 'abc', NONCE_C.toUpperCase(), `${NONCE_C}00`, 'zz'.repeat(16)]) {
      expect(() => proofInputBytes(PROOF_DOMAIN_SERVER, bad, NONCE_S)).toThrow(TypeError);
      expect(() => proofInputBytes(PROOF_DOMAIN_SERVER, NONCE_C, bad)).toThrow(TypeError);
    }
  });
});

describe('CP-063 §4.4 — prover and verifier', () => {
  const proofS = computeProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S);
  const proofC = computeProof(T, PROOF_DOMAIN_CLIENT, NONCE_C, NONCE_S);

  test('the pinned proofs for the published vectors', () => {
    expect(proofS).toBe('ba790a5177b9c5c98f347182f5b04b7ca8be758df22304347a940fc20b416cd2');
    expect(proofC).toBe('10ea0679418cd79f8e7e2abb0b40d4241d01f7f0c1fff705013aaaab16801324');
    expect(proofS).toHaveLength(PROOF_HEX_CHARS);
  });

  test('POSITIVE CONTROL: the verifier accepts what its own prover produced', () => {
    // Without this, every negative below would pass on a verifier that refuses everything.
    expect(verifyProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S, proofS)).toBe(true);
    expect(verifyProof(T, PROOF_DOMAIN_CLIENT, NONCE_C, NONCE_S, proofC)).toBe(true);
  });

  test('domain separation: a server proof does not verify in the client domain', () => {
    // The concrete attack: without domain separation both MACs cover the same two nonces
    // under the same key, so a squatter could echo the server's proof back as the client's.
    expect(proofS).not.toBe(proofC);
    expect(verifyProof(T, PROOF_DOMAIN_CLIENT, NONCE_C, NONCE_S, proofS)).toBe(false);
    expect(verifyProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S, proofC)).toBe(false);
  });

  test('possession is what admits: a one-bit-different T is refused', () => {
    const wrong = new Uint8Array(T);
    wrong[31] = wrong[31]! ^ 0x01;
    expect(verifyProof(wrong, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S, proofS)).toBe(false);
  });

  test('the transcript is bound, not just the key: swapped nonces are refused', () => {
    expect(verifyProof(T, PROOF_DOMAIN_SERVER, NONCE_S, NONCE_C, proofS)).toBe(false);
  });

  test('malformed proofs RETURN false and never throw — timingSafeEqual throws on length', () => {
    // Evidence §12.7 measured the length-mismatch throw under this runtime. A verifier that
    // forwarded a short proof to timingSafeEqual would raise instead of refusing, putting a
    // peer error on the same path as our own defects.
    for (const bad of ['', 'zz', proofS.slice(0, -1), `${proofS}0`, proofS.toUpperCase(), null, 42, undefined, {}]) {
      expect(() => verifyProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S, bad as unknown)).not.toThrow();
      expect(verifyProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S, bad as unknown)).toBe(false);
    }
  });

  test('a wrong-sized T is refused by the prover', () => {
    expect(() => computeProof(new Uint8Array(31), PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S)).toThrow(TypeError);
    expect(() => computeProof(new Uint8Array(33), PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S)).toThrow(TypeError);
  });

  test('generators produce the pinned wire shapes, and fresh values', () => {
    const a = generateNonce();
    const b = generateNonce();
    expect(a).toHaveLength(NONCE_HEX_CHARS);
    expect(a).toMatch(/^[0-9a-f]+$/);
    expect(a).not.toBe(b);                        // CSPRNG, not a constant
    expect(generateToken()).toHaveLength(TOKEN_BYTES);
    expect(bytesToHex(generateToken())).not.toBe(bytesToHex(generateToken()));
  });
});

describe('CP-063 §4.4 — flight schemas are strict in both directions', () => {
  test('flight 1 is permanently content-free: exactly { nonce_c }', () => {
    const ok = parseHandshakeClientHello(encodeHandshakeClientHello(NONCE_C));
    expect(ok.ok).toBe(true);

    // Anything else at all — this is what a squatter is allowed to learn, and it must
    // stay worthless.
    expect(parseHandshakeClientHello(JSON.stringify({ nonce_c: NONCE_C, pid: 1 })).ok).toBe(false);
    expect(parseHandshakeClientHello(JSON.stringify({})).ok).toBe(false);
    expect(parseHandshakeClientHello(JSON.stringify({ nonce_c: NONCE_C.toUpperCase() })).ok).toBe(false);
    expect(parseHandshakeClientHello(`{"nonce_c":"${NONCE_C}","nonce_c":"${NONCE_S}"}`).ok).toBe(false);
  });

  test('flight 2 is exactly { nonce_s, proof_s }', () => {
    const proofS = computeProof(T, PROOF_DOMAIN_SERVER, NONCE_C, NONCE_S);
    expect(parseHandshakeServerProof(encodeHandshakeServerProof(NONCE_S, proofS)).ok).toBe(true);
    expect(parseHandshakeServerProof(JSON.stringify({ nonce_s: NONCE_S })).ok).toBe(false);
    expect(parseHandshakeServerProof(JSON.stringify({ nonce_s: NONCE_S, proof_s: proofS, extra: 1 })).ok).toBe(false);
    // A proof of the wrong length is a schema rejection, before any crypto runs.
    expect(parseHandshakeServerProof(JSON.stringify({ nonce_s: NONCE_S, proof_s: 'ab' })).ok).toBe(false);
  });

  test('flight 3 is exactly { proof_c, pid, startTime }', () => {
    const proofC = computeProof(T, PROOF_DOMAIN_CLIENT, NONCE_C, NONCE_S);
    const ok = parseHandshakeClientProof(encodeHandshakeClientProof(proofC, 4321, 'st-0001'));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value).toEqual({ proof_c: proofC, pid: 4321, startTime: 'st-0001' });

    expect(parseHandshakeClientProof(JSON.stringify({ proof_c: proofC, pid: 0, startTime: 'x' })).ok).toBe(false);
    expect(parseHandshakeClientProof(JSON.stringify({ proof_c: proofC, pid: 1.5, startTime: 'x' })).ok).toBe(false);
    expect(parseHandshakeClientProof(JSON.stringify({ proof_c: proofC, pid: 1, startTime: '' })).ok).toBe(false);
    expect(parseHandshakeClientProof(JSON.stringify({ proof_c: proofC, pid: 1 })).ok).toBe(false);
  });

  test('the health object requires a profile exactly when state is ready', () => {
    const ready: HealthObject = {
      protocolVersion: PROTOCOL_VERSION,
      buildIdentity: '0.1.0',
      workerGeneration: 'a'.repeat(32),
      state: 'ready',
      singletonScope: null,
      // Reuse the file's existing PROFILE rather than building a second compared core: two
      // constructions of the same thing drift, and this one is about the health schema.
      executionProfile: PROFILE,
      runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
    };
    expect(parseHealthObject(encodeHealthObject(ready)).ok).toBe(true);

    // A `ready` frame with a null profile is exactly the shape that would let a client send
    // text against a worker whose profile it never validated.
    expect(parseHealthObject(encodeHealthObject({ ...ready, executionProfile: null })).ok).toBe(false);
    expect(parseHealthObject(encodeHealthObject({ ...ready, runtimeFacts: null })).ok).toBe(false);

    // And the converse: a non-ready frame must carry nulls, so "starting with a profile"
    // cannot masquerade as validated.
    const starting: HealthObject = {
      ...ready, state: 'starting', workerGeneration: null, executionProfile: null, runtimeFacts: null,
    };
    expect(parseHealthObject(encodeHealthObject(starting)).ok).toBe(true);
    expect(parseHealthObject(encodeHealthObject({ ...starting, executionProfile: ready.executionProfile })).ok)
      .toBe(false);

    // There is no `worker_absent` state — §4.4 removed it deliberately.
    expect(parseHealthObject(JSON.stringify({ ...starting, state: 'worker_absent' })).ok).toBe(false);
  });
});

/* ========================================================================= */
/* §4.8a — the `go` release flight, canonical bytes PINNED                    */
/* ========================================================================= */

/**
 * **G-2's first row, discharged: the `go` flight's literal bytes.**
 *
 * §13.3 records *"the exact 91-byte JSON / 95-byte framed `go` flight with `5b000000`
 * prefix"*, and until this block **nothing asserted it**. Every consumer —
 * `worker-host.ts:675` and three fixtures — calls `encodeWorkerRelease` and then reads the
 * result back through `parseWorkerRelease`, so a key reordering, an inserted space, or a
 * renamed field round-trips through our own encoder and parser and passes all of them. The
 * bytes are a contract with a peer built from **another revision**; only a literal holds it.
 *
 * **The expectations below are literals on purpose.** They are not composed from
 * `PROTOCOL_VERSION`, `WORKER_RELEASE_KIND` or `encodeWorkerRelease` — deriving an
 * expectation from the value under test is the exact defect G-2 records for
 * `L2_NORM_TOLERANCE`, where a changed constant moves the test with it. Change any of the
 * three here and this block fails, which is what "pinned" has to mean operationally.
 */
describe('CP-063 §4.8a — the `go` release flight, canonical bytes PINNED', () => {
  /** A fixed published test vector, not a real generation — the same shape §4.8a pins. */
  const GO_GENERATION = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
  const GO_JSON =
    '{"protocolVersion":"1.0","kind":"go","workerGeneration":"0f1e2d3c4b5a69788796a5b4c3d2e1f0"}';

  test('the JSON is the exact pinned 91 bytes, key order included', () => {
    expect(encodeWorkerRelease(GO_GENERATION)).toBe(GO_JSON);
    expect(Buffer.byteLength(GO_JSON, 'utf8')).toBe(91);
    // ASCII-only, so the character count and the byte count coincide. Asserted rather than
    // assumed: a non-ASCII field value would silently break the equivalence the 91 rests on.
    expect(GO_JSON.length).toBe(91);
  });

  test('the framed flight is exactly 95 bytes behind a `5b000000` length prefix', () => {
    const framed = encodeRequestFrame(encodeWorkerRelease(GO_GENERATION));
    expect(framed.byteLength).toBe(95);
    expect(framed.subarray(0, LENGTH_PREFIX_BYTES).toString('hex')).toBe('5b000000');
    // The whole flight, not only its prefix: the body is compared against the pinned JSON's
    // own bytes, so a change anywhere in the frame — prefix, encoding, or payload — fails.
    expect(framed.toString('hex')).toBe(`5b000000${Buffer.from(GO_JSON, 'utf8').toString('hex')}`);
  });

  test('THE PIN IS NOT VACUOUS — a plausible reordering is different bytes our own parser accepts', () => {
    // Same three fields, same values, same 91-byte length, different bytes. This is the
    // change the existing semantic round-trip cannot see, and it is why the assertions above
    // have to be literals rather than `toEqual` against a decoded object.
    const reordered = JSON.stringify({
      kind: 'go',
      protocolVersion: '1.0',
      workerGeneration: GO_GENERATION,
    });
    expect(Buffer.byteLength(reordered, 'utf8')).toBe(91);
    expect(reordered).not.toBe(GO_JSON);

    // Both parse — which is correct behaviour for a JSON object parser, and exactly the gap.
    expect(parseWorkerRelease(reordered).ok).toBe(true);
    expect(parseWorkerRelease(GO_JSON).ok).toBe(true);
  });

  test('the pinned bytes round-trip through the real parser to the same generation', () => {
    // The pin would be worthless if the literal above were not the thing the peer parses.
    const parsed = parseWorkerRelease(GO_JSON);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.workerGeneration).toBe(GO_GENERATION);
      expect(parsed.value.kind).toBe('go');
      expect(parsed.value.protocolVersion).toBe('1.0');
    }
  });
});
