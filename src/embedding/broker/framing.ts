/**
 * CP-063 Stage A — length-prefix framing. ONE implementation serves both boundaries.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3).
 * Frozen by: CP-063 §4.6 (client↔supervisor) and §4.8a (supervisor↔worker).
 *
 * ## Why framing exists at all
 *
 * The channel is a **byte stream** in both directions. Windows named pipes created by Node
 * are `PIPE_TYPE_BYTE | PIPE_READMODE_BYTE`, and `SOCK_STREAM` Unix domain sockets are
 * likewise byte streams. Neither preserves message boundaries: one write may arrive as
 * several reads, several writes may arrive coalesced in one read, and a read may end
 * mid-message. §4.8a chooses inherited stdin/stdout pipes for the worker boundary, which
 * are also byte streams — so a single discipline serves both and there is no second
 * implementation to keep in step.
 *
 * ## Frame formats (§4.6)
 *
 *   Request:  u32le totalLength  · totalLength bytes UTF-8 JSON
 *   Response: u32le headerLength · headerLength bytes UTF-8 JSON header
 *                                · success only: itemCount × dimensions × 4 bytes LE Float32
 *
 * **The payload length is derivable from the header**, so a reader always knows how many
 * bytes remain before the next frame begins. That is what makes coalescing tractable.
 *
 * ## PROVISIONAL protocol coupling, deliberately minimal
 *
 * `protocol.ts` owns the real schemas and is **not** built yet — the health handshake
 * changes with the §4.3 mechanism-2 replacement. Framing needs exactly three header fields
 * to derive a payload length, so only those are declared here, marked provisional. Nothing
 * else about the protocol is encoded in this module.
 */

/* ------------------------------------------------------------------------- */
/* Bounds — stated as numbers by §4.6, reproduced with their derivations       */
/* ------------------------------------------------------------------------- */

/** 128 items × 2,048 JS chars, worst case 6 UTF-8 bytes/char under JSON `\uXXXX`
 *  escaping = 1,572,864 bytes, plus profile/identifiers/JSON structure, rounded to a
 *  clean bound. */
export const REQUEST_FRAME_MAX_BYTES = 2_097_152;

export const RESPONSE_HEADER_MAX_BYTES = 8_192;

export const MAX_ITEM_COUNT = 128;
export const VECTOR_DIMENSIONS = 768;
/** Transport ceiling; the profile-specific parser still requires its exact stored width. */
export const MAX_VECTOR_DIMENSIONS = 1024;
export const FLOAT32_BYTES = 4;

/** Shared v2/v3 transport ceiling: `4 + 8,192 + 128 × 1,024 × 4` = 532,484. */
export const RESPONSE_FRAME_MAX_BYTES =
  4 + RESPONSE_HEADER_MAX_BYTES + MAX_ITEM_COUNT * MAX_VECTOR_DIMENSIONS * FLOAT32_BYTES;

/** `4 + 8,192` = 8,196. */
export const FAILURE_FRAME_MAX_BYTES = 4 + RESPONSE_HEADER_MAX_BYTES;

export const LENGTH_PREFIX_BYTES = 4;

/* ------------------------------------------------------------------------- */
/* Errors — closed vocabulary; every one of these is connection-fatal          */
/* ------------------------------------------------------------------------- */

export type FramingErrorReason =
  /** A declared length exceeds its cap. Detected from the 4-byte prefix alone and
   *  reported **without allocating** the declared size (§4.6 memory-exhaustion guard). */
  | 'oversize_prefix'
  /** The peer closed mid-frame. The partial buffer is discarded and any request awaiting
   *  that frame fails; a truncated frame is never treated as a short valid one. */
  | 'truncated_at_close'
  /** The header is not valid UTF-8 JSON, or is not an object. */
  | 'malformed_header'
  /** The payload length derived from the header is negative, non-integral, or would take
   *  the frame past its cap. */
  | 'payload_bounds'
  /** A frame could not be fully written. §4.6 makes this connection-fatal: a byte stream
   *  offers no way to un-write a half-written frame. */
  | 'partial_write';

export class FramingError extends Error {
  readonly reason: FramingErrorReason;
  constructor(reason: FramingErrorReason, detail?: string) {
    super(detail === undefined ? reason : `${reason}: ${detail}`);
    this.name = 'FramingError';
    this.reason = reason;
  }
}

/* ------------------------------------------------------------------------- */
/* Encoding                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * The on-the-wire size of the request frame `json` would produce, prefix included.
 *
 * Exported so a **writer** can ask the question before committing to the write.
 * {@link encodeRequestFrame} answers an over-cap frame by throwing, and `FramedChannel.send`
 * marks the channel fatal on any encode failure — so on the client that throw fails *every
 * other outstanding request on the connection*, not merely the offending one. §4.6 reserves
 * connection-fatal handling for a frame that *cannot be completed* mid-stream; an ordinary
 * caller mistake is `invalid_request` (*"all-null; **never** resend; this is a client bug"*),
 * which is correlatable and local.
 *
 * The predicate lives here, beside the cap and the encoder that enforces it, so the local
 * refusal and the encoder cannot disagree. A second copy of `4 + byteLength > cap` at the
 * call site is how a guard silently stops matching the thing it guards.
 */
export function requestFrameByteLength(json: string): number {
  return LENGTH_PREFIX_BYTES + Buffer.byteLength(json, 'utf8');
}

/** Whether `json` fits §4.6's 2 MiB request cap. See {@link requestFrameByteLength}. */
export function requestFrameFits(json: string): boolean {
  return requestFrameByteLength(json) <= REQUEST_FRAME_MAX_BYTES;
}

export function encodeRequestFrame(json: string): Buffer {
  const body = Buffer.from(json, 'utf8');
  if (!requestFrameFits(json)) {
    throw new FramingError('oversize_prefix', `request frame ${LENGTH_PREFIX_BYTES + body.byteLength} > ${REQUEST_FRAME_MAX_BYTES}`);
  }
  const out = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES + body.byteLength);
  out.writeUInt32LE(body.byteLength, 0);
  body.copy(out, LENGTH_PREFIX_BYTES);
  return out;
}

/**
 * Encode a response frame. `payload` is present only for a success response, and its
 * length must equal `itemCount × dimensions × 4` — the value a reader will derive from the
 * header. A mismatch here would desynchronise the stream at the *reader*, so it is
 * rejected at the writer where the cause is still visible.
 */
export function encodeResponseFrame(headerJson: string, payload?: Uint8Array): Buffer {
  const header = Buffer.from(headerJson, 'utf8');
  if (header.byteLength > RESPONSE_HEADER_MAX_BYTES) {
    throw new FramingError('oversize_prefix', `response header ${header.byteLength} > ${RESPONSE_HEADER_MAX_BYTES}`);
  }
  const payloadLength = payload?.byteLength ?? 0;
  const total = LENGTH_PREFIX_BYTES + header.byteLength + payloadLength;
  if (total > RESPONSE_FRAME_MAX_BYTES) {
    throw new FramingError('payload_bounds', `response frame ${total} > ${RESPONSE_FRAME_MAX_BYTES}`);
  }
  const out = Buffer.allocUnsafe(total);
  out.writeUInt32LE(header.byteLength, 0);
  header.copy(out, LENGTH_PREFIX_BYTES);
  if (payload && payloadLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payloadLength).copy(out, LENGTH_PREFIX_BYTES + header.byteLength);
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Decoding                                                                   */
/* ------------------------------------------------------------------------- */

export type FrameKind = 'request' | 'response';

/** PROVISIONAL (see module note): the only header fields framing needs, to derive a
 *  payload length. `protocol.ts` owns the real schema. */
interface PayloadDerivableHeader {
  status?: unknown;
  itemCount?: unknown;
  dimensions?: unknown;
}

export interface DecodedFrame {
  /** The JSON text — the whole frame for a request, the header for a response. */
  readonly json: string;
  /**
   * The raw JSON **bytes**, copied out of the read buffer.
   *
   * `json` above is produced by `toString('utf8')`, which **silently substitutes U+FFFD for
   * malformed sequences**. §4.5 requires strict parsing to *reject* malformed UTF-8, and
   * that decision is unrecoverable from the decoded string — a replacement character is
   * indistinguishable from one the peer legitimately sent. `protocol.ts` therefore performs
   * its own fatal decode over these bytes.
   */
  readonly jsonBytes: Buffer;
  /** Success-response Float32 payload, copied out of the read buffer. Absent otherwise. */
  readonly payload?: Buffer;
}

/**
 * Stateful stream reader implementing §4.6's discipline.
 *
 * Usage: `push(chunk)` then drain `next()` until it returns `null`; call `end()` when the
 * peer closes so a partial buffer is reported rather than silently dropped.
 */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly kind: FrameKind;

  constructor(kind: FrameKind) {
    this.kind = kind;
  }

  private get prefixCap(): number {
    return this.kind === 'request' ? REQUEST_FRAME_MAX_BYTES - LENGTH_PREFIX_BYTES : RESPONSE_HEADER_MAX_BYTES;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.buffer = this.buffer.byteLength === 0 ? Buffer.from(b) : Buffer.concat([this.buffer, b]);
  }

  /** Bytes retained as the head of the next frame. Trailing bytes are never discarded. */
  get pendingBytes(): number {
    return this.buffer.byteLength;
  }

  /**
   * Decode the next complete frame, or `null` if more bytes are required.
   *
   * **The oversize check happens on the PREFIX, before any allocation.** It reads four
   * bytes, compares a number, and throws. It never calls `Buffer.alloc(declared)` and never
   * waits for the declared bytes to arrive — "allocate then validate" is exactly what §4.6
   * forbids, and a reader that merely waits would hold the connection open for a peer that
   * has already declared an impossible frame.
   */
  next(): DecodedFrame | null {
    if (this.buffer.byteLength < LENGTH_PREFIX_BYTES) return null;

    const declared = this.buffer.readUInt32LE(0);
    if (declared > this.prefixCap) {
      throw new FramingError('oversize_prefix', `declared ${declared} > cap ${this.prefixCap}`);
    }

    if (this.buffer.byteLength < LENGTH_PREFIX_BYTES + declared) return null;

    // Copied out of the read buffer before `consume()` re-slices it (§4.6).
    const jsonBytes = Buffer.from(this.buffer.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + declared));
    const json = jsonBytes.toString('utf8');

    if (this.kind === 'request') {
      this.consume(LENGTH_PREFIX_BYTES + declared);
      return { json, jsonBytes };
    }

    // Response: derive the payload length from the header.
    let header: PayloadDerivableHeader;
    try {
      const parsed: unknown = JSON.parse(json);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new FramingError('malformed_header', 'header is not a JSON object');
      }
      header = parsed as PayloadDerivableHeader;
    } catch (e) {
      if (e instanceof FramingError) throw e;
      throw new FramingError('malformed_header', 'header is not valid JSON');
    }

    const payloadLength = derivePayloadLength(header);
    if (LENGTH_PREFIX_BYTES + declared + payloadLength > RESPONSE_FRAME_MAX_BYTES) {
      throw new FramingError('payload_bounds', `frame would be ${LENGTH_PREFIX_BYTES + declared + payloadLength} > ${RESPONSE_FRAME_MAX_BYTES}`);
    }

    if (this.buffer.byteLength < LENGTH_PREFIX_BYTES + declared + payloadLength) return null;

    // Copy the payload out before the read buffer is released or re-sliced (§4.6).
    const payload = payloadLength > 0
      ? Buffer.from(this.buffer.subarray(LENGTH_PREFIX_BYTES + declared, LENGTH_PREFIX_BYTES + declared + payloadLength))
      : undefined;

    this.consume(LENGTH_PREFIX_BYTES + declared + payloadLength);
    return payload ? { json, jsonBytes, payload } : { json, jsonBytes };
  }

  /** Drain every complete frame currently buffered — §4.6's coalescing rule. */
  drain(): DecodedFrame[] {
    const out: DecodedFrame[] = [];
    for (;;) {
      const f = this.next();
      if (f === null) return out;
      out.push(f);
    }
  }

  /**
   * Signal peer close. A non-empty buffer at close is a **truncated frame**, never a short
   * valid one — §4.6 requires discarding it and failing whatever awaited it.
   */
  end(): void {
    this.closed = true;
    if (this.buffer.byteLength > 0) {
      const held = this.buffer.byteLength;
      this.buffer = Buffer.alloc(0);
      throw new FramingError('truncated_at_close', `${held} byte(s) buffered at peer close`);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private consume(n: number): void {
    this.buffer = this.buffer.byteLength === n ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(n));
  }
}

function derivePayloadLength(header: PayloadDerivableHeader): number {
  if (header.status !== 'ok') return 0;
  const { itemCount, dimensions } = header;
  if (typeof itemCount !== 'number' || !Number.isInteger(itemCount) || itemCount < 0 || itemCount > MAX_ITEM_COUNT) {
    throw new FramingError('payload_bounds', `itemCount ${String(itemCount)}`);
  }
  if (typeof dimensions !== 'number' || !Number.isInteger(dimensions) || dimensions <= 0 || dimensions > MAX_VECTOR_DIMENSIONS) {
    throw new FramingError('payload_bounds', `dimensions ${String(dimensions)}`);
  }
  return itemCount * dimensions * FLOAT32_BYTES;
}

/* ------------------------------------------------------------------------- */
/* Writing — settlement and the connection-fatal partial write                */
/* ------------------------------------------------------------------------- */

/** The minimum a byte sink must expose for §4.6's backpressure rule. */
export interface ByteSink {
  write(chunk: Uint8Array): boolean;
  once(event: 'drain', listener: () => void): unknown;
  readonly destroyed?: boolean;
}

/**
 * Write one frame, honouring write settlement, and treat any failure to complete it as
 * **connection-fatal**.
 *
 * §4.6's reasoning, restated because it is the rule most likely to be softened by an
 * implementer: a byte stream offers no way to un-write a half-written frame. If a peer
 * stops draining mid-frame and the writer abandons the write, the next frame resyncs at an
 * arbitrary payload offset and **four Float32 bytes are read as a length prefix**. So a
 * frame that cannot be completed fails by closing that connection; partial-frame
 * abandonment without close is forbidden.
 *
 * The caller closes the connection on `FramingError('partial_write')`; this function does
 * not own the socket's lifetime.
 */
export async function writeFrame(sink: ByteSink, frame: Uint8Array, drainTimeoutMs = 30_000): Promise<void> {
  if (sink.destroyed === true) {
    throw new FramingError('partial_write', 'sink already destroyed');
  }
  const accepted = sink.write(frame);
  if (accepted) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new FramingError('partial_write', `no drain within ${drainTimeoutMs} ms`));
    }, drainTimeoutMs);
    sink.once('drain', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}
