/**
 * CP-063 Stage A — framing discipline (§9.1 item 4; §4.6, §4.8a).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3).
 *
 * ## Coverage, stated precisely
 *
 * §7.2a maps this file to §9.1 items **4 and 5**. Item 4's framing clauses are covered
 * here. Two things are **not** covered and are not claimed:
 *
 *   - **Item 5 (supervisor↔worker transport)** lives in
 *     `embedding-broker-transport.test.ts` — it needs a real child process, not a buffer.
 *   - **Item 4's `requestId` clauses** — non-reuse within a connection, and discarding a
 *     late response for a retired ID — are **request/response semantics owned by
 *     `protocol.ts`**, which is deliberately not built at step 3 because the health
 *     handshake changes with the §4.3 mechanism-2 replacement. They are deferred with that
 *     module, not dropped.
 *
 * Framing is pure byte logic, so these tests are platform-independent.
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

const prefixOnly = (declared: number): Buffer => {
  const b = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES);
  b.writeUInt32LE(declared, 0);
  return b;
};

describe('CP-063 §4.6 — frame bounds are the exact numbers the CP states', () => {
  test('caps reproduce §4.6 arithmetic', () => {
    expect(REQUEST_FRAME_MAX_BYTES).toBe(2_097_152);
    expect(RESPONSE_HEADER_MAX_BYTES).toBe(8_192);
    // 4 + 8,192 + 128 × 768 × 4
    expect(RESPONSE_FRAME_MAX_BYTES).toBe(401_412);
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
    expect(bad({ status: 'ok', itemCount: 1, dimensions: VECTOR_DIMENSIONS + 1 })).toThrow(FramingError);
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
