/**
 * CP-063 Stage A — supervisor↔worker transport over inherited stdin/stdout.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3).
 * Frozen by: CP-063 §4.8a, over the framing discipline of §4.6.
 *
 * ## Why inherited pipes rather than Bun child IPC (§4.8a)
 *
 * 1. **Bun child IPC cannot satisfy the contract.** `Subprocess.send(message)` is
 *    message-oriented and returns `void` — no `write() → false`, no `drain`, no write
 *    settlement — so §4.6's byte-stream framing and backpressure rules are unimplementable
 *    on it as written.
 * 2. **Inherited pipes are private by construction.** They are descriptors handed to the
 *    child, not entries in any namespace, so no other process can reach them. This removes
 *    the Windows account-boundary coupling entirely: an inherited pipe is not an NPFS named
 *    object and carries no default DACL. **This boundary therefore needs no access-control
 *    proof** — which is why step 3 is independent of the §4.3 mechanism-2 question.
 * 3. **They are byte streams**, so `framing.ts` serves both boundaries unchanged.
 *
 * ## stdout is a PROTOCOL CHANNEL, and that is a real failure mode
 *
 * stdin and stdout carry protocol bytes and nothing else. All worker logging goes to
 * **stderr**, which the supervisor captures. A single stray `console.log` in the worker
 * corrupts the frame stream — it is not hypothetical, it is one line of ordinary code.
 *
 * A0 measured a bare import as stdout-pure while ORT printed **136 bytes to stderr**. That
 * establishes a bare import does not pollute stdout; it does **not** establish that nothing
 * ever will — model-download progress, other warning paths, and future `console.log` calls
 * all remain live, and only stdout is fatal. {@link reserveStdoutForProtocol} therefore
 * captures the real descriptor and neuters the JS-visible writers **before** any import.
 *
 * ## Scope at step 3
 *
 * This module owns the **byte channel and its lifecycle**, not request semantics.
 * `protocol.ts` owns schemas and the health handshake and is deliberately not built —
 * the handshake changes with the §4.3 mechanism-2 replacement. What is here is what
 * framing and transport need, and no more.
 */

import type { Buffer as NodeBuffer } from 'node:buffer';

import {
  FrameReader,
  FramingError,
  encodeRequestFrame,
  encodeResponseFrame,
  writeFrame,
  type ByteSink,
  type DecodedFrame,
} from './framing.js';

/* ------------------------------------------------------------------------- */
/* Worker side — reserving stdout                                             */
/* ------------------------------------------------------------------------- */

export interface ReservedStdout {
  /**
   * Write protocol bytes to the real descriptor.
   *
   * Returns the underlying `write()` settlement signal so a caller can honour §4.6's
   * backpressure rule. Discarding it and returning a bare `true` would claim a settlement
   * that was never observed, which is the one thing §4.6 forbids a writer to do.
   */
  writeProtocol(bytes: Uint8Array): boolean;
  /** Bytes any neutered writer attempted to emit — diagnostic only; never trusted as a
   *  purity proof, because an in-process instrument can fail silently in the safe
   *  direction. The authoritative purity check is the PARENT reading raw child bytes. */
  readonly divertedByteCount: number;
}

/**
 * Reserve stdout for protocol bytes **before importing ORT or Transformers**.
 *
 * §4.8a requires the redirect to complete before the literal
 * `await import('../../write/embedding-core.js')`, because ESM hoisting would otherwise load the
 * governed stack before stdout was protected.
 *
 * `console.log` and `process.stdout.write` are both rebound. That is deliberate and it is
 * *not* sufficient on its own: in Bun, console methods can reach fd 1 natively without
 * passing through the JS property, so a native writer can still bypass this. The guard
 * reduces the ordinary failure mode (a stray `console.log` in our own code); the
 * authoritative evidence remains the parent's byte-level read of the child's stdout.
 */
export function reserveStdoutForProtocol(): ReservedStdout {
  const realWrite = process.stdout.write.bind(process.stdout);
  let diverted = 0;

  const divert = (chunk: unknown): boolean => {
    if (typeof chunk === 'string') diverted += Buffer.byteLength(chunk, 'utf8');
    else if (chunk instanceof Uint8Array) diverted += chunk.byteLength;
    return true;
  };

  // Anything that is not protocol goes to stderr, which the supervisor captures.
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
    divert(chunk);
    try { process.stderr.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array)); } catch { /* diagnostics must never be fatal */ }
    return true;
  };
  // eslint-disable-next-line no-console
  console.log = (...args: unknown[]) => {
    divert(args.map((a) => String(a)).join(' '));
    try { process.stderr.write(`${args.map((a) => String(a)).join(' ')}\n`); } catch { /* ignore */ }
  };

  return {
    writeProtocol(bytes: Uint8Array): boolean {
      return realWrite(bytes as unknown as NodeBuffer);
    },
    get divertedByteCount(): number {
      return diverted;
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Channel                                                                    */
/* ------------------------------------------------------------------------- */

export interface TransportEvents {
  onFrame(frame: DecodedFrame): void;
  /** Every framing error on this boundary is connection-fatal (§4.6). */
  onFatal(error: FramingError): void;
  /** Peer closed. Outstanding work must be failed, never left awaiting (§4.8a). */
  onClose(): void;
}

export interface ReadableByteSource {
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
}

/**
 * A framed byte channel over one readable and one writable half.
 *
 * The same class serves both ends: the supervisor reads the worker's stdout and writes the
 * worker's stdin; the worker reads its own stdin and writes its reserved stdout.
 */
export class FramedChannel {
  private readonly reader: FrameReader;
  private readonly sink: ByteSink;
  private readonly events: TransportEvents;
  private fatal = false;

  constructor(kind: 'request' | 'response', source: ReadableByteSource, sink: ByteSink, events: TransportEvents) {
    this.reader = new FrameReader(kind);
    this.sink = sink;
    this.events = events;

    source.on('data', (chunk: Uint8Array) => { this.ingest(chunk); });
    source.on('end', () => { this.finish(); });
    source.on('close', () => { this.finish(); });
  }

  private ingest(chunk: Uint8Array): void {
    if (this.fatal) return;
    try {
      this.reader.push(chunk);
      // Coalescing: drain every complete frame before returning (§4.6).
      for (const frame of this.reader.drain()) this.events.onFrame(frame);
    } catch (e) {
      this.fail(e);
    }
  }

  private finish(): void {
    if (this.fatal) return;
    try {
      this.reader.end();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.events.onClose();
  }

  private fail(e: unknown): void {
    this.fatal = true;
    this.events.onFatal(e instanceof FramingError ? e : new FramingError('malformed_header', String(e)));
  }

  get isFatal(): boolean {
    return this.fatal;
  }

  /** Write a pre-encoded frame. A failure to complete it is connection-fatal (§4.6). */
  async send(frame: Uint8Array): Promise<void> {
    if (this.fatal) throw new FramingError('partial_write', 'channel already fatal');
    try {
      await writeFrame(this.sink, frame);
    } catch (e) {
      // Preserve outbound origin before onFatal settles a handshake. Incoming
      // FrameReader failures never produce partial_write (CP-stm-079 C-A2).
      const error = e instanceof FramingError ? e : new FramingError('partial_write', String(e));
      this.fail(error);
      throw error;
    }
  }

  sendRequest(json: string): Promise<void> {
    return this.send(encodeRequestFrame(json));
  }

  sendResponse(headerJson: string, payload?: Uint8Array): Promise<void> {
    return this.send(encodeResponseFrame(headerJson, payload));
  }
}

/* ------------------------------------------------------------------------- */
/* Float32 payload helpers — bitwise, never value-wise                        */
/* ------------------------------------------------------------------------- */

/**
 * Encode Float32 values little-endian.
 *
 * Built from a `Uint32` bit-pattern view rather than by assigning numbers, because a NaN
 * assigned through `Float32Array` may be canonicalised and lose its payload — and the
 * acceptance bar for this whole proposal is **bitwise** equality.
 */
export function encodeFloat32Bits(bitPatterns: readonly number[]): Uint8Array {
  const out = new Uint8Array(bitPatterns.length * 4);
  const view = new DataView(out.buffer);
  bitPatterns.forEach((bits, i) => { view.setUint32(i * 4, bits >>> 0, true); });
  return out;
}

/** Read back the raw bit patterns. Comparison must be on these, never on Float32 values:
 *  `===` silently passes any NaN for any other, so a value-wise comparator cannot detect a
 *  corrupted NaN payload at all. */
export function decodeFloat32Bits(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 4 <= bytes.byteLength; i += 4) out.push(view.getUint32(i, true));
  return out;
}

/**
 * The hostile Float32 bit patterns §4.8a requires a transport to carry intact — the set A0
 * used, which is what makes this comparable to the measured Q2 result.
 */
export const HOSTILE_FLOAT32_BITS: readonly number[] = [
  0x7fc00000, // quiet NaN
  0x7f800001, // signalling NaN
  0xffc00000, // negative NaN
  0x7f800000, // +Infinity
  0xff800000, // -Infinity
  0x80000000, // negative zero
  0x00000000, // positive zero
  0x00000001, // smallest denormal
  0x007fffff, // largest denormal
  0x00800000, // smallest normal
  0x7f7fffff, // max normal
  0x3f800000, // 1.0
  0xbf800000, // -1.0
  0x40490fdb, // pi
  0xc0490fdb, // -pi
];
