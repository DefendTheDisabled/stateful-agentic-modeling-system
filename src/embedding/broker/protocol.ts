/**
 * CP-063 Stage A — protocol v1.0: schemas, reason vocabulary, strict parsing, bounds.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 4).
 * Frozen by: CP-063 §4.4 (health), §4.5 (request), §4.6 (framing and result), DD-16, DD-18.
 *
 * ## What this module owns, and what it deliberately does not
 *
 * `framing.ts` owns byte boundaries; this module owns what those bytes *mean*. It is pure
 * schema and validation: no I/O, no transport, no ORT, no model code. It is on the client
 * path, so the §4.8 step 1 lightweight-client rule binds it exactly as it binds
 * `execution-profile.ts` — it imports `node:` builtins and sibling broker modules only.
 *
 * ## PROVISIONAL: the health handshake
 *
 * §4.4's health schema is declared here as a **clearly marked provisional stub and is not
 * pinned**. Rev 33 replaces §4.3's per-accept peer-identity check with a possession-proof
 * handshake and touches §4.4 in doing so, so pinning the health frame now would freeze a
 * shape that is known to be changing. The embedding request/response schemas below are NOT
 * provisional in that sense — they are pinned by §4.5/§4.6 and exercised by A1.
 *
 * ## Peer-caused errors are RETURNED, never thrown
 *
 * Every parser returns a typed result. A malformed frame is something a peer did, and
 * throwing would conflate it with a defect of ours — the supervisor must be able to answer
 * `invalid_request` (§4.6) without an exception path that also catches our own bugs. Errors
 * carry a short content-free detail: §4.1's privacy rule forbids echoing caller text, and a
 * parser is precisely where offending content is in hand and would be easiest to leak.
 */

import {
  MAX_ITEM_COUNT,
  VECTOR_DIMENSIONS,
  FLOAT32_BYTES,
} from './framing.js';
import { hasExactComparedCoreKeys, type ComparedCore } from './execution-profile.js';

/* ------------------------------------------------------------------------- */
/* Version and bounds (§4.5, §4.6)                                            */
/* ------------------------------------------------------------------------- */

/** DD-16: one literal, matched exactly by both sides. No minor negotiation. */
export const PROTOCOL_VERSION = '1.0';

/** §4.5: each item is at most 2,048 **JavaScript characters** (UTF-16 code units), which is
 *  the unit `embedding.ts`'s own `substring(0, 2048)` operates in. Not bytes, not code
 *  points — a code-point bound would truncate astral text differently from production. */
export const MAX_TEXT_CHARS = 2_048;

export const MAX_BATCH_ITEMS = MAX_ITEM_COUNT;
export const REQUEST_ID_MIN_CHARS = 1;
export const REQUEST_ID_MAX_CHARS = 64;
export const MIN_BUDGET_MS = 1;
export const MAX_BUDGET_MS = 60_000;

/* ------------------------------------------------------------------------- */
/* Closed vocabularies                                                        */
/* ------------------------------------------------------------------------- */

export type RequestKind = 'query' | 'document' | 'document_batch';
export type ServiceClass = 'foreground' | 'background';
export type WorkerState = 'starting' | 'ready' | 'draining';

/**
 * §4.6's failure vocabulary, exactly.
 *
 * `model_unavailable` is Rev 32's addition and is **not** an alias for `unavailable`:
 * `unavailable` means *no ready worker*, while `model_unavailable` means a ready, live
 * worker whose model-owning provider produced no vector without making its realm terminal.
 * Collapsing them would erase the distinction between "nothing is running" and "something is
 * running and declining to answer", which is the distinction §4.10 acts on.
 */
export type FailureReason =
  | 'unavailable'
  | 'profile_mismatch'
  | 'invalid_request'
  | 'queue_full'
  | 'timeout'
  | 'worker_failed'
  | 'model_unavailable';

export const FAILURE_REASONS: readonly FailureReason[] = [
  'unavailable', 'profile_mismatch', 'invalid_request', 'queue_full', 'timeout',
  'worker_failed', 'model_unavailable',
] as const;

const REQUEST_KINDS: readonly RequestKind[] = ['query', 'document', 'document_batch'] as const;
const SERVICE_CLASSES: readonly ServiceClass[] = ['foreground', 'background'] as const;

/* ------------------------------------------------------------------------- */
/* Schemas                                                                    */
/* ------------------------------------------------------------------------- */

export interface EmbeddingRequest {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly executionProfile: ComparedCore;
  readonly kind: RequestKind;
  readonly serviceClass: ServiceClass;
  readonly remainingBudgetMs: number;
  readonly texts: readonly string[];
}

const EMBEDDING_REQUEST_KEYS = [
  'executionProfile', 'kind', 'protocolVersion', 'remainingBudgetMs', 'requestId',
  'serviceClass', 'texts',
] as const;

export interface SuccessHeader {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly workerGeneration: string | null;
  readonly status: 'ok';
  readonly itemCount: number;
  readonly dimensions: number;
}

export interface FailureHeader {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly workerGeneration: string | null;
  readonly status: 'error';
  readonly reason: FailureReason;
}

export type ResponseHeader = SuccessHeader | FailureHeader;

/**
 * PROVISIONAL (see module note) — §4.4's health frames, pending Rev 33's possession-proof
 * handshake. Declared so the shape is visible and typed; **not pinned**, and no Stage-A
 * result in this pass depends on it.
 */
export interface ProvisionalHealthRequest {
  readonly protocolVersion: string;
  readonly op: 'health';
}

/** PROVISIONAL — see {@link ProvisionalHealthRequest}. */
export interface ProvisionalHealthResponse {
  readonly protocolVersion: string;
  readonly buildIdentity: string;
  readonly workerGeneration: string | null;
  readonly state: WorkerState;
  readonly executionProfile: ComparedCore | null;
  readonly runtimeFacts: unknown | null;
}

/* ------------------------------------------------------------------------- */
/* Parse results — returned, never thrown                                     */
/* ------------------------------------------------------------------------- */

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: 'invalid_request'; readonly detail: string };

const reject = (detail: string): ParseResult<never> => ({ ok: false, reason: 'invalid_request', detail });

/* ------------------------------------------------------------------------- */
/* Strict JSON: fatal UTF-8, and duplicate top-level keys                     */
/* ------------------------------------------------------------------------- */

const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Decode UTF-8 **fatally** (§4.5: strict parsing rejects malformed UTF-8).
 *
 * `Buffer.toString('utf8')` substitutes U+FFFD for malformed sequences *silently*, and that
 * decision cannot be undone downstream — a substituted replacement character is
 * indistinguishable from one the peer legitimately sent. This is why `DecodedFrame` carries
 * the raw bytes.
 */
export function decodeUtf8Strict(bytes: Uint8Array): ParseResult<string> {
  try {
    return { ok: true, value: FATAL_UTF8.decode(bytes) };
  } catch {
    return reject('malformed utf-8');
  }
}

/**
 * Find a duplicated **top-level** key, or `null`.
 *
 * `JSON.parse` silently keeps the last of a duplicated key, so a duplicate is invisible in
 * the parsed object and must be detected in the text. The scan tracks structural depth and
 * string state, and treats a depth-1 string as a key only when the next non-space character
 * is `:` — so a string *value* that happens to look like a key is not counted, and keys
 * nested inside `texts` or `executionProfile` are out of scope by depth.
 */
export function findDuplicateTopLevelKey(json: string): string | null {
  const seen = new Set<string>();
  let depth = 0;
  let i = 0;

  while (i < json.length) {
    const ch = json[i]!;

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < json.length) {
        if (json[i] === '\\') { i += 2; continue; }
        if (json[i] === '"') break;
        i += 1;
      }
      i += 1; // past the closing quote

      if (depth === 1) {
        let j = i;
        while (j < json.length && (json[j] === ' ' || json[j] === '\t' || json[j] === '\n' || json[j] === '\r')) j += 1;
        if (json[j] === ':') {
          let key: string;
          try {
            key = JSON.parse(json.slice(start, i)) as string;
          } catch {
            return null; // malformed; the JSON.parse below will reject it with a better message
          }
          if (seen.has(key)) return key;
          seen.add(key);
        }
      }
      continue;
    }

    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    i += 1;
  }
  return null;
}

function parseStrictObject(json: string): ParseResult<Record<string, unknown>> {
  const duplicate = findDuplicateTopLevelKey(json);
  if (duplicate !== null) return reject(`duplicate field: ${duplicate}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return reject('not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return reject('not a JSON object');
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): string | null {
  const actual = Object.keys(value).sort();
  const want = [...expected].sort();
  for (const k of actual) if (!want.includes(k)) return `unknown field: ${k}`;
  for (const k of want) if (!actual.includes(k)) return `missing field: ${k}`;
  return null;
}

/* ------------------------------------------------------------------------- */
/* Request parsing (§4.5)                                                     */
/* ------------------------------------------------------------------------- */

const isAsciiPrintable = (s: string): boolean => /^[\x20-\x7e]+$/.test(s);

/** Parse from raw frame bytes — the strict path, because UTF-8 validity is only decidable
 *  here (see {@link decodeUtf8Strict}). */
export function parseEmbeddingRequestBytes(bytes: Uint8Array): ParseResult<EmbeddingRequest> {
  const decoded = decodeUtf8Strict(bytes);
  if (!decoded.ok) return decoded;
  return parseEmbeddingRequest(decoded.value);
}

export function parseEmbeddingRequest(json: string): ParseResult<EmbeddingRequest> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const o = obj.value;

  const keyError = exactKeys(o, EMBEDDING_REQUEST_KEYS);
  if (keyError !== null) return reject(keyError);

  if (o.protocolVersion !== PROTOCOL_VERSION) return reject('protocolVersion mismatch');

  const requestId = o.requestId;
  if (typeof requestId !== 'string'
    || requestId.length < REQUEST_ID_MIN_CHARS
    || requestId.length > REQUEST_ID_MAX_CHARS
    || !isAsciiPrintable(requestId)) {
    return reject('requestId must be 1-64 printable ASCII characters');
  }

  const kind = o.kind;
  if (typeof kind !== 'string' || !REQUEST_KINDS.includes(kind as RequestKind)) return reject('kind');

  const serviceClass = o.serviceClass;
  if (typeof serviceClass !== 'string' || !SERVICE_CLASSES.includes(serviceClass as ServiceClass)) {
    return reject('serviceClass');
  }

  const budget = o.remainingBudgetMs;
  if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < MIN_BUDGET_MS || budget > MAX_BUDGET_MS) {
    return reject('remainingBudgetMs must be an integer in [1, 60000]');
  }

  const profile = o.executionProfile;
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return reject('executionProfile');
  if (!hasExactComparedCoreKeys(profile)) return reject('executionProfile key set');

  const texts = o.texts;
  if (!Array.isArray(texts)) return reject('texts must be an array');
  for (const t of texts) {
    if (typeof t !== 'string') return reject('texts must contain only strings');
    // UTF-16 code units, matching the provider's own truncation unit.
    if (t.length > MAX_TEXT_CHARS) return reject(`text exceeds ${MAX_TEXT_CHARS} characters`);
  }

  // §4.5: any disagreement between `kind` and the length of `texts` is a rejection.
  const k = kind as RequestKind;
  if (k === 'document_batch') {
    if (texts.length < 1 || texts.length > MAX_BATCH_ITEMS) return reject('document_batch requires 1-128 texts');
  } else if (texts.length !== 1) {
    return reject(`${k} requires exactly 1 text`);
  }

  return {
    ok: true,
    value: {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      executionProfile: profile as unknown as ComparedCore,
      kind: k,
      serviceClass: serviceClass as ServiceClass,
      remainingBudgetMs: budget,
      texts: texts as string[],
    },
  };
}

export function encodeEmbeddingRequest(request: EmbeddingRequest): string {
  return JSON.stringify(request);
}

/* ------------------------------------------------------------------------- */
/* Response header parsing (§4.6)                                             */
/* ------------------------------------------------------------------------- */

const SUCCESS_HEADER_KEYS = ['dimensions', 'itemCount', 'protocolVersion', 'requestId', 'status', 'workerGeneration'] as const;
const FAILURE_HEADER_KEYS = ['protocolVersion', 'reason', 'requestId', 'status', 'workerGeneration'] as const;

/** 32 lowercase hex characters, or null when no worker has started (§3.5.2, §4.4). */
export function isWorkerGeneration(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^[0-9a-f]{32}$/.test(value));
}

export function parseResponseHeader(json: string): ParseResult<ResponseHeader> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const o = obj.value;

  if (o.protocolVersion !== PROTOCOL_VERSION) return reject('protocolVersion mismatch');
  if (typeof o.requestId !== 'string') return reject('requestId');
  if (!isWorkerGeneration(o.workerGeneration)) return reject('workerGeneration');

  if (o.status === 'ok') {
    const keyError = exactKeys(o, SUCCESS_HEADER_KEYS);
    if (keyError !== null) return reject(keyError);
    const { itemCount, dimensions } = o;
    if (typeof itemCount !== 'number' || !Number.isInteger(itemCount) || itemCount < 0 || itemCount > MAX_ITEM_COUNT) {
      return reject('itemCount');
    }
    if (dimensions !== VECTOR_DIMENSIONS) return reject('dimensions');
    return { ok: true, value: { protocolVersion: PROTOCOL_VERSION, requestId: o.requestId, workerGeneration: o.workerGeneration, status: 'ok', itemCount, dimensions } };
  }

  if (o.status === 'error') {
    const keyError = exactKeys(o, FAILURE_HEADER_KEYS);
    if (keyError !== null) return reject(keyError);
    if (typeof o.reason !== 'string' || !FAILURE_REASONS.includes(o.reason as FailureReason)) return reject('reason');
    return { ok: true, value: { protocolVersion: PROTOCOL_VERSION, requestId: o.requestId, workerGeneration: o.workerGeneration, status: 'error', reason: o.reason as FailureReason } };
  }

  return reject('status');
}

export function encodeSuccessHeader(requestId: string, workerGeneration: string | null, itemCount: number): string {
  const header: SuccessHeader = {
    protocolVersion: PROTOCOL_VERSION, requestId, workerGeneration, status: 'ok',
    itemCount, dimensions: VECTOR_DIMENSIONS,
  };
  return JSON.stringify(header);
}

/** §4.6: `workerGeneration` is echoed in **every** response header, failures included —
 *  `worker_failed` is precisely when a client most needs to know which generation died. */
export function encodeFailureHeader(requestId: string, workerGeneration: string | null, reason: FailureReason): string {
  const header: FailureHeader = {
    protocolVersion: PROTOCOL_VERSION, requestId, workerGeneration, status: 'error', reason,
  };
  return JSON.stringify(header);
}

/* ------------------------------------------------------------------------- */
/* Vector payload — bitwise, and alignment-safe                               */
/* ------------------------------------------------------------------------- */

/** §4.6 fixes little-endian Float32 in both directions, so a big-endian host is a protocol
 *  violation rather than a different profile (§3.5.1, "Deliberate omissions"). */
export const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Encode vectors as little-endian Float32 bytes.
 *
 * The bytes are taken from the source `Float32Array`'s own buffer rather than written back
 * through `DataView.setFloat32`, because a round trip through a JS number **canonicalises
 * NaN payloads** — and the acceptance bar for this whole proposal is bitwise equality. This
 * is also byte-for-byte the convention the step-1 oracle used to produce its base64
 * (`Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)`), so A1 compares like with like.
 */
export function encodeVectorPayload(vectors: readonly Float32Array[]): Uint8Array {
  if (!HOST_IS_LITTLE_ENDIAN) throw new Error('big-endian host: §4.6 fixes little-endian Float32');
  const out = new Uint8Array(vectors.length * VECTOR_DIMENSIONS * FLOAT32_BYTES);
  let offset = 0;
  for (const v of vectors) {
    if (v.length !== VECTOR_DIMENSIONS) throw new Error(`vector length ${v.length} != ${VECTOR_DIMENSIONS}`);
    out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), offset);
    offset += v.byteLength;
  }
  return out;
}

/**
 * Decode a Float32 payload with **bounds-checked reads and no typed-array alignment
 * assumption** (§4.6), copying each vector out so the transport buffer can be released.
 *
 * A `new Float32Array(bytes.buffer, bytes.byteOffset, n)` view would throw whenever the
 * frame's payload does not begin on a 4-byte boundary — which depends on the header's
 * length, i.e. on the peer. So the bytes are copied into a freshly allocated (therefore
 * aligned) buffer instead.
 */
export function decodeVectorPayload(bytes: Uint8Array, itemCount: number, dimensions: number): ParseResult<Float32Array[]> {
  if (!HOST_IS_LITTLE_ENDIAN) return reject('big-endian host');
  if (!Number.isInteger(itemCount) || itemCount < 0 || itemCount > MAX_ITEM_COUNT) return reject('itemCount');
  if (dimensions !== VECTOR_DIMENSIONS) return reject('dimensions');

  const expected = itemCount * dimensions * FLOAT32_BYTES;
  if (bytes.byteLength !== expected) return reject(`payload ${bytes.byteLength} != expected ${expected}`);

  const out: Float32Array[] = [];
  const stride = dimensions * FLOAT32_BYTES;
  for (let i = 0; i < itemCount; i += 1) {
    const copy = new ArrayBuffer(stride);
    new Uint8Array(copy).set(bytes.subarray(i * stride, (i + 1) * stride));
    out.push(new Float32Array(copy));
  }
  return { ok: true, value: out };
}

/* ------------------------------------------------------------------------- */
/* requestId lifetime (§4.5, §9.1 item 4) — deferred WITH this module          */
/* ------------------------------------------------------------------------- */

/**
 * Per-connection `requestId` custody.
 *
 * §4.5 requires an id never be reused **for the lifetime of the connection** — not merely
 * unique among outstanding requests. The reason is stated there and is the whole point:
 * a late result arriving after a client-side timeout must not be able to misassociate with
 * a newer request bearing a recycled id. That makes "retired" a permanent state, so this
 * registry keeps every id it has ever seen rather than only the live ones.
 */
export class ConnectionRequestIds {
  private readonly issued = new Set<string>();
  private readonly retired = new Set<string>();

  /** Returns false if the id has ever been used on this connection. */
  register(id: string): boolean {
    if (this.issued.has(id)) return false;
    this.issued.add(id);
    return true;
  }

  /** Mark an id dead — the client timed out, or the request failed. */
  retire(id: string): void {
    this.retired.add(id);
  }

  isIssued(id: string): boolean { return this.issued.has(id); }
  isRetired(id: string): boolean { return this.retired.has(id); }

  /**
   * §9.1 item 4: a late response for a retired id is discarded. An unknown id is discarded
   * too — it belongs to no request this connection ever made.
   */
  shouldDiscardResponse(id: string): boolean {
    return this.retired.has(id) || !this.issued.has(id);
  }

  get issuedCount(): number { return this.issued.size; }
  get retiredCount(): number { return this.retired.size; }
}

/* ------------------------------------------------------------------------- */
/* Client-side text hygiene (§4.5)                                            */
/* ------------------------------------------------------------------------- */

/**
 * Drop lone surrogates so serialized output is well-formed regardless of transport (§4.5).
 *
 * **Deliberately NOT applied on the Stage-A A1 path**, and the reason is worth stating.
 * A1's bar is bitwise equality against an oracle that passed *raw* text to the provider, so
 * the worker must receive the identical UTF-16 code-unit sequence; sanitizing on one side
 * only would change the input rather than test the transport. Transport does not require it
 * either — `JSON.stringify` emits lone surrogates as `\udXXX` escapes (well-formed
 * `JSON.stringify`, ES2019), so they survive the wire exactly. F3 separately measured that
 * the incumbent tokenizer *discards* lone surrogates, so the two paths are equivalent at the
 * model; that equivalence is an argument for the sanitizer being harmless, not a licence to
 * apply it asymmetrically under a bitwise test.
 */
export function sanitizeToCodePointBoundaries(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}
