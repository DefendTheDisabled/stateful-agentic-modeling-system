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
 * ## The possession-proof handshake — PINNED-PROVISIONAL at Rev 33 (step 7)
 *
 * Step 4 left §4.4's health schema a deliberately unpinned stub, because Rev 33 was known to
 * be replacing §4.3's per-accept peer-identity check and touching §4.4 in doing so. Rev 33
 * has landed, so the stub is replaced here by the real four-flight schema, its canonical
 * HMAC input bytes, and its domain separation.
 *
 * **"Pinned-provisional" is §4.4's own term and it means exactly this:** these bytes are
 * fixed for Stage A and Stage B and may change only as a *recorded experimental-schema
 * change* before Phase D, where they freeze publicly. They are recorded in the Stage-A
 * evidence report so a later reader can tell what was actually exercised.
 *
 * **Why the prover and verifier live here rather than in `client.ts` and `supervisor.ts`.**
 * §7.2a assigns this module "pinned-provisional HMAC canonical bytes and domain separation",
 * and names `node:crypto` imports in both of the other two. Writing the MAC twice — once per
 * side — is precisely how a mutual-authentication exchange acquires a silent asymmetry: the
 * two implementations agree on the happy path and diverge on some boundary, and the failure
 * presents as an unreachable peer rather than as a code defect. One implementation, used by
 * both sides, removes that class of defect entirely. `node:crypto` is a `node:` builtin, so
 * this does not widen the import rule stated above, and §9.1 item 21's client-purity
 * population is about model code, which this is not.
 *
 * The embedding request/response schemas are pinned by §4.5/§4.6 and exercised by A1.
 *
 * ## Peer-caused errors are RETURNED, never thrown
 *
 * Every parser returns a typed result. A malformed frame is something a peer did, and
 * throwing would conflate it with a defect of ours — the supervisor must be able to answer
 * `invalid_request` (§4.6) without an exception path that also catches our own bugs. Errors
 * carry a short content-free detail: §4.1's privacy rule forbids echoing caller text, and a
 * parser is precisely where offending content is in hand and would be easiest to leak.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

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

/**
 * §4.5's hard ceiling on `remainingBudgetMs` — the **enforcer's** half of a bound the sender
 * also holds as `constants.ts`'s `REMAINING_BUDGET_MAX_MS`.
 *
 * ## Raised 60,000 → 120,000 at Stage B, on the Principal's decision
 *
 * B5 measured the CPU/q8 cost of a full 128 × 2,048-character batch at ~38 s median, which
 * puts the derived budget at 59,600 ms — **400 ms below the old ceiling**, and the worst
 * observed repeat implied a need of 62,197 ms, *outside what the wire schema could express at
 * all*. Three things carry the raise:
 *
 * 1. **Parity with the incumbent's batch composition is load-bearing.** A1 measured scalar
 *    versus batch output differing 18/18 on CPU/q8, so shrinking the façade's 128-item
 *    partition to fit a timeout would change vectors. The budget must accommodate the
 *    partition, not the other way round.
 * 2. **The CPU path is a fallback**, and a *background* batch waiting up to two minutes there
 *    is acceptable; the foreground query bound was untouched by this change and is what a user
 *    waits on. *(It was 200 ms when this was written. B5 (b) later measured a foreground query
 *    expiring against another request's in-flight chunk and added a head-of-line allowance, so
 *    the live value is `foregroundBudgetMs('query', …)`. Named rather than restated — the
 *    figure here is history and the ceiling decision did not depend on it.)*
 * 3. **The 60,000 figure was set without a cost model.** It was Stage A's stated provisional
 *    value, and §5.2 is explicit that *"Stage B replaces the values with measured ones."*
 *
 * **This raises no landed derived value.** The clamp was not binding at any legal batch size
 * — `MAX_BATCH_ITEMS` is 128 and the derived budget there is 59,600 either side of the change
 * — so `CONSERVATIVE_CLASSIFICATION_BOUND_MS` was 179,600 either side of it too, and the
 * custody deadline with it. *(That claim is about THIS change and stays true. The bound has
 * since moved to 194,000 under B5 (b)'s head-of-line allowance — a different input, not a
 * revision of this one. `constants.ts` holds the live derivation.)* What moves here is
 * **headroom**: the clamp begins to bind at a measured per-item cost of
 * ~615 ms/item rather than ~302, so a host about twice as slow as the measured one is still
 * expressible. Under the old ceiling the *worst observed repeat's* implied 324 ms/item would
 * already have clamped, silently dropping the 1.5× margin.
 *
 * PINNED-PROVISIONAL: §4.5's bound is not frozen until Phase D, and this is not a wire-format
 * change — the canonical frame bytes are unaffected, and a peer that only ever sends ≤ 60,000
 * remains legal.
 */
export const MAX_BUDGET_MS = 120_000;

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
  | 'model_unavailable'
  | 'input_refused';

/** Incumbent v2 reasons. input_refused is admitted separately, only in profile v3. */
export const FAILURE_REASONS: readonly Exclude<FailureReason, 'input_refused'>[] = [
  'unavailable', 'profile_mismatch', 'invalid_request', 'queue_full', 'timeout',
  'worker_failed', 'model_unavailable',
] as const;

const REQUEST_KINDS: readonly RequestKind[] = ['query', 'document', 'document_batch'] as const;
const SERVICE_CLASSES: readonly ServiceClass[] = ['foreground', 'background'] as const;
const WORKER_STATES: readonly WorkerState[] = ['starting', 'ready', 'draining'] as const;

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

/**
 * §4.5's kind/item-count agreement, stated **once** and used in both directions.
 *
 * §4.5: *"`texts` holds exactly 1 item for `query` and `document`, and 1–128 items for
 * `document_batch`"*, and *"Strict parsing rejects … any disagreement between `kind` and the
 * length of `texts`."*
 *
 * **Why this is a shared function rather than two copies.** The receiving side has always
 * enforced this ({@link parseEmbeddingRequestBytes}); the *sending* side never did, so an
 * over-length batch reached {@link encodeRequestFrame}, whose throw is connection-fatal —
 * failing every other outstanding request on the connection instead of yielding one
 * correlatable `invalid_request`. Adding the check to the client as a second copy of the
 * bound is how the two silently drift: raise `MAX_BATCH_ITEMS` in one place and the guard
 * stops guarding while every test stays green. One definition cannot drift from itself.
 *
 * Returns the rejection detail, or `null` when the pair is legal. A string-or-null return is
 * deliberate over a boolean: the receive-side rejection message is part of a wire-visible
 * contract that already existed, and re-deriving it at the call site would reintroduce the
 * duplication this function removes.
 */
export function itemCountViolation(kind: RequestKind, itemCount: number): string | null {
  if (kind === 'document_batch') {
    return itemCount < 1 || itemCount > MAX_BATCH_ITEMS
      ? `document_batch requires 1-${MAX_BATCH_ITEMS} texts`
      : null;
  }
  return itemCount === 1 ? null : `${kind} requires exactly 1 text`;
}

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
 * §4.4 flight 1, client → server: exactly `{ nonce_c }`.
 *
 * **Permanently content-free.** §4.4 states this in those words: the opening flight carries
 * no proof, process identity, profile, request text, or other field. It is what a squatter is
 * allowed to learn, and it must stay worthless — which is why `pid`/`startTime` live in
 * flight 3, after the server has proven itself, and not here.
 */
export interface HandshakeClientHello {
  readonly nonce_c: string;
}

/** §4.4 flight 2, server → client: exactly `{ nonce_s, proof_s }`. The server proves first. */
export interface HandshakeServerProof {
  readonly nonce_s: string;
  readonly proof_s: string;
}

/**
 * §4.4 flight 3, client → server, sent **only after `proof_s` verifies**: exactly
 * `{ proof_c, pid, startTime }`.
 *
 * `pid`/`startTime` are a **self-report for §5's one-connection-per-plugin-process registry**.
 * §4.4 is explicit that this is *"not authenticated identity and not a security control"* — a
 * same-user process can lie and is already trusted under F4. It catches honest duplicate
 * clients and stale bookkeeping, nothing more, and no code may treat it as identity.
 */
export interface HandshakeClientProof {
  readonly proof_c: string;
  readonly pid: number;
  readonly startTime: string;
}

/**
 * §4.4 flight 4 — the post-proof health object, sent only after `proof_c` verifies and the
 * duplicate check passes. Header-only frame.
 *
 * `state` describes **the supervisor's view of its worker**. §4.4 removes any separate
 * `worker_absent` value deliberately: a mutually proven supervisor with no ready worker
 * reports `starting` or `draining`, and the client treats either as unavailable (§3.4).
 */
export interface HealthObject {
  readonly protocolVersion: string;
  readonly buildIdentity: string;
  readonly workerGeneration: string | null;
  readonly state: WorkerState;
  readonly executionProfile: ComparedCore | null;
  readonly runtimeFacts: unknown | null;
  /**
   * §4.3 Stage-B — which namespace this supervisor's singleton objects were created in, as
   * the elector recorded it. `null` means the supervisor could not establish it.
   *
   * **Deliberately NOT gated on `state === 'ready'`**, unlike the two fields above. The scope
   * is a property of the generation's custody objects, not of the worker, and the states in
   * which it is most worth reading — `starting`, and above all `draining` — are exactly the
   * ones where a ready-gated field would be null. §13.5.1 requires evidence of *"which
   * singleton scope was actually achieved"*; a fact that disappears whenever the supervisor is
   * unwell is not that evidence.
   *
   * ## What this MUST NOT be used for, recorded because the misuse is attractive
   *
   * It is **not** an input to destructive repair. A monitor is tempted to compare this against
   * its own resolution before terminating a tree by outer-job name — but the two triggers that
   * reach repair make that comparison worthless or unsafe. An unresponsive supervisor sends no
   * health at all, so there is nothing to compare; and a peer that answers while failing the
   * §4.4 possession proof is, by construction, a peer whose frames are attacker-controlled
   * under F4 — reading a namespace out of it and acting destructively on the answer would let
   * an unproven peer steer a kill. This field is trustworthy only **after** proof succeeds,
   * which is precisely the path (`stale_records` / `not_ready`) on which §4.11.4 forbids
   * repair outright. Its value is post-proof observability and forked-singleton diagnosis, and
   * the open-side name fallback in `adapter-win32.ts` — not this field — is what keeps repair
   * addressing the right tree.
   */
  readonly singletonScope: 'global' | 'local' | null;
}

const CLIENT_HELLO_KEYS = ['nonce_c'] as const;
const SERVER_PROOF_KEYS = ['nonce_s', 'proof_s'] as const;
const CLIENT_PROOF_KEYS = ['pid', 'proof_c', 'startTime'] as const;
const HEALTH_OBJECT_KEYS = [
  'buildIdentity', 'executionProfile', 'protocolVersion', 'runtimeFacts', 'singletonScope',
  'state', 'workerGeneration',
] as const;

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
    // Interpolated rather than written out: a third literal of the same bound is a third
    // thing to forget. This message is wire-visible, so its *shape* is the contract; the
    // numbers in it must track the bound they report.
    return reject(`remainingBudgetMs must be an integer in [${MIN_BUDGET_MS}, ${MAX_BUDGET_MS}]`);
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
  const countViolation = itemCountViolation(k, texts.length);
  if (countViolation !== null) return reject(countViolation);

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

export function parseResponseHeader(json: string, dimensionsExpected = VECTOR_DIMENSIONS,
  profileVersion: ComparedCore['profileVersion'] = '2'): ParseResult<ResponseHeader> {
  if (dimensionsExpected !== (profileVersion === '3' ? 1024 : VECTOR_DIMENSIONS)) return reject('profile dimensions');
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
    if (typeof dimensions !== 'number' || dimensions !== dimensionsExpected) return reject('dimensions');
    return { ok: true, value: { protocolVersion: PROTOCOL_VERSION, requestId: o.requestId, workerGeneration: o.workerGeneration, status: 'ok', itemCount, dimensions } };
  }

  if (o.status === 'error') {
    const keyError = exactKeys(o, FAILURE_HEADER_KEYS);
    if (keyError !== null) return reject(keyError);
    if (typeof o.reason !== 'string' || !(FAILURE_REASONS.some(reason => reason === o.reason)
      || profileVersion === '3' && o.reason === 'input_refused')) return reject('reason');
    return { ok: true, value: { protocolVersion: PROTOCOL_VERSION, requestId: o.requestId, workerGeneration: o.workerGeneration, status: 'error', reason: o.reason as FailureReason } };
  }

  return reject('status');
}

export function encodeSuccessHeader(requestId: string, workerGeneration: string | null, itemCount: number,
  dimensions = VECTOR_DIMENSIONS): string {
  const header: SuccessHeader = {
    protocolVersion: PROTOCOL_VERSION, requestId, workerGeneration, status: 'ok',
    itemCount, dimensions,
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
/* §4.4 possession-proof handshake — canonical bytes, PINNED-PROVISIONAL       */
/* ------------------------------------------------------------------------- */

/** §4.3/§4.11.5: `T` is exactly 32 raw CSPRNG bytes, read from `R/token`. **Never serialized
 *  onto the channel** — §9.1 item 9(h) scans both wire directions for it in four encodings. */
export const TOKEN_BYTES = 32;

/** §4.4: each nonce is 16 CSPRNG bytes, on the wire as 32 lowercase hex ASCII characters. */
export const NONCE_BYTES = 16;
export const NONCE_HEX_CHARS = NONCE_BYTES * 2;

/** §4.4: each proof is the 32-byte HMAC-SHA256 output, on the wire as 64 lowercase hex. */
export const PROOF_BYTES = 32;
export const PROOF_HEX_CHARS = PROOF_BYTES * 2;

/**
 * §4.4's domain separation literals, UTF-8 encoded into the MAC input.
 *
 * They are what stops flight 2's proof being replayable as flight 3's: both MACs cover the
 * same two nonces under the same key, so **without the domain the two proofs would be
 * byte-identical** and a squatter could echo the server's own proof back as the client's.
 */
export const PROOF_DOMAIN_SERVER = 'server';
export const PROOF_DOMAIN_CLIENT = 'client';

export type ProofDomain = typeof PROOF_DOMAIN_SERVER | typeof PROOF_DOMAIN_CLIENT;

const LOWERCASE_HEX = /^[0-9a-f]*$/;

/** Exactly `chars` lowercase hex. Uppercase is rejected: §4.4 pins the wire form, and
 *  accepting both would make the recorded canonical bytes ambiguous. */
export function isLowercaseHexOfLength(value: unknown, chars: number): value is string {
  return typeof value === 'string' && value.length === chars && LOWERCASE_HEX.test(value);
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** `LP(x) = u32le(byteLength(x)) || x` — §4.4's length-prefix encoding. */
function lengthPrefixed(part: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + part.length);
  new DataView(out.buffer).setUint32(0, part.length, true);
  out.set(part, 4);
  return out;
}

/**
 * §4.4's canonical HMAC input: `LP(domain) || LP(nonce_c) || LP(nonce_s)`.
 *
 * **The nonces enter as their 16 RAW bytes, not as their 32 hex characters** — §4.4 says
 * "decode each nonce to its 16 raw bytes". Feeding the hex text instead would produce a
 * different MAC that still verifies against itself, so both sides would agree and the
 * recorded canonical bytes would be wrong. That is why the exact bytes are recorded in the
 * evidence report rather than merely described.
 *
 * **No generation enters either MAC.** §4.4: per-election rotation of `T` is already the
 * generation discriminator, `workerGeneration` has a different lifecycle, and §3.5 permits no
 * third identity.
 *
 * Length-prefixing is what makes the concatenation unambiguous: without it,
 * `("server", a, b)` and `("serve", "ra", b)` would produce identical input.
 */
export function proofInputBytes(domain: ProofDomain, nonceCHex: string, nonceSHex: string): Uint8Array {
  if (!isLowercaseHexOfLength(nonceCHex, NONCE_HEX_CHARS)) {
    throw new TypeError('nonce_c must be 32 lowercase hex characters');
  }
  if (!isLowercaseHexOfLength(nonceSHex, NONCE_HEX_CHARS)) {
    throw new TypeError('nonce_s must be 32 lowercase hex characters');
  }
  const parts = [
    lengthPrefixed(new TextEncoder().encode(domain)),
    lengthPrefixed(hexToBytes(nonceCHex)),
    lengthPrefixed(hexToBytes(nonceSHex)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/* ------------------------------------------------------------------------- */
/* §4.4 prover and verifier — one implementation, used by both sides           */
/* ------------------------------------------------------------------------- */

/**
 * Compute a flight-2 or flight-3 proof. `token` MUST be the raw 32 bytes of `T`.
 *
 * `node:crypto` availability under Bun 1.3.14 is **measured, not assumed** — Stage-A evidence
 * §12.7 reproduces RFC 4231 Test Case 1 exactly and records `randomBytes(32)` returning 32
 * bytes. §4.4's "assumed until Stage A measures them" is discharged there.
 */
export function computeProof(token: Uint8Array, domain: ProofDomain, nonceCHex: string, nonceSHex: string): string {
  if (token.length !== TOKEN_BYTES) throw new TypeError(`T must be exactly ${TOKEN_BYTES} bytes`);
  const mac = createHmac('sha256', token);
  mac.update(proofInputBytes(domain, nonceCHex, nonceSHex));
  return mac.digest('hex');
}

/**
 * Constant-time verification of a peer's proof.
 *
 * **The length check is not defensive padding — it is a call-site obligation §4.4 states and
 * evidence §12.7 measured.** `timingSafeEqual` *throws* on a length mismatch under this
 * runtime. A verifier that passed a short proof straight to it would raise an exception
 * instead of returning false; §4.4 makes every crypto exception connection-fatal, so the peer
 * would still be refused — but the refusal would travel an exception path shared with our own
 * defects, and "wrong length" would become indistinguishable from "our code is broken".
 * Rejecting the wrong decoded length *before* the call keeps a peer error a peer error.
 *
 * Returns a boolean and never throws for peer-supplied input: `false` is the only outcome a
 * bad proof can produce.
 */
export function verifyProof(
  token: Uint8Array,
  domain: ProofDomain,
  nonceCHex: string,
  nonceSHex: string,
  presented: unknown,
): boolean {
  if (!isLowercaseHexOfLength(presented, PROOF_HEX_CHARS)) return false;
  let expectedHex: string;
  try {
    expectedHex = computeProof(token, domain, nonceCHex, nonceSHex);
  } catch {
    return false;
  }
  const a = hexToBytes(expectedHex);
  const b = hexToBytes(presented);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** §4.4: 16 CSPRNG bytes as 32 lowercase hex. */
export function generateNonce(): string {
  return randomBytes(NONCE_BYTES).toString('hex');
}

/** §4.11.5: a fresh 32-byte CSPRNG `T`. The election-lock holder is its only writer. */
export function generateToken(): Uint8Array {
  return new Uint8Array(randomBytes(TOKEN_BYTES));
}

/* ------------------------------------------------------------------------- */
/* §4.4 flight parsing — any missing, duplicate, reordered, oversized, or       */
/* extra field is connection-fatal                                             */
/* ------------------------------------------------------------------------- */

export function parseHandshakeClientHello(json: string): ParseResult<HandshakeClientHello> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const keyError = exactKeys(obj.value, CLIENT_HELLO_KEYS);
  if (keyError !== null) return reject(keyError);
  const nonceC = obj.value.nonce_c;
  if (!isLowercaseHexOfLength(nonceC, NONCE_HEX_CHARS)) return reject('nonce_c');
  return { ok: true, value: { nonce_c: nonceC } };
}

export function parseHandshakeServerProof(json: string): ParseResult<HandshakeServerProof> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const keyError = exactKeys(obj.value, SERVER_PROOF_KEYS);
  if (keyError !== null) return reject(keyError);
  const nonceS = obj.value.nonce_s;
  const proofS = obj.value.proof_s;
  if (!isLowercaseHexOfLength(nonceS, NONCE_HEX_CHARS)) return reject('nonce_s');
  if (!isLowercaseHexOfLength(proofS, PROOF_HEX_CHARS)) return reject('proof_s');
  return { ok: true, value: { nonce_s: nonceS, proof_s: proofS } };
}

/** §4.4 flight 3. `startTime` is the adapter's bounded canonical process-start token
 *  (§4.11.2), carried as an opaque string — this module never interprets it. */
export function parseHandshakeClientProof(json: string): ParseResult<HandshakeClientProof> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const keyError = exactKeys(obj.value, CLIENT_PROOF_KEYS);
  if (keyError !== null) return reject(keyError);

  const proofC = obj.value.proof_c;
  if (!isLowercaseHexOfLength(proofC, PROOF_HEX_CHARS)) return reject('proof_c');

  const pid = obj.value.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return reject('pid must be a positive integer');

  const startTime = obj.value.startTime;
  if (typeof startTime !== 'string'
    || startTime.length < 1
    || startTime.length > 64
    || !isAsciiPrintable(startTime)) {
    return reject('startTime must be 1-64 printable ASCII characters');
  }

  return { ok: true, value: { proof_c: proofC, pid, startTime } };
}

export function parseHealthObject(json: string): ParseResult<HealthObject>
  | { readonly ok: false; readonly reason: 'invalid_request'; readonly detail: string; readonly incompatibleProtocol: string } {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const o = obj.value;
  // Read only the envelope before interpreting this version's body. Callers may
  // trust this refusal ONLY after server proof; a future body need not match ours.
  if (typeof o.protocolVersion === 'string' && o.protocolVersion.length > 0 && o.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: 'invalid_request', detail: 'protocolVersion mismatch', incompatibleProtocol: o.protocolVersion };
  }
  const keyError = exactKeys(o, HEALTH_OBJECT_KEYS);
  if (keyError !== null) return reject(keyError);

  if (o.protocolVersion !== PROTOCOL_VERSION) return reject('protocolVersion mismatch');
  if (typeof o.buildIdentity !== 'string' || o.buildIdentity.length < 1) return reject('buildIdentity');
  if (!isWorkerGeneration(o.workerGeneration)) return reject('workerGeneration');

  const state = o.state;
  if (typeof state !== 'string' || !WORKER_STATES.includes(state as WorkerState)) return reject('state');

  // Validated OUTSIDE the `ready` gate below, because the field is not ready-gated: see
  // `HealthObject.singletonScope`. A closed two-value vocabulary plus `null`; anything else is
  // a malformed frame rather than an unknown-but-tolerable extension, exactly as `state` is.
  const scope = o.singletonScope;
  if (scope !== null && scope !== 'global' && scope !== 'local') return reject('singletonScope');

  // §4.4: `executionProfile` and `runtimeFacts` are JSON null unless `state` is `ready`.
  // Enforced in both directions — a `ready` health frame with a null profile is exactly the
  // shape that would let a client send text against an unverified worker.
  const profile = o.executionProfile;
  if (state === 'ready') {
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return reject('executionProfile');
    if (!hasExactComparedCoreKeys(profile)) return reject('executionProfile key set');
    if (o.runtimeFacts === null || o.runtimeFacts === undefined) return reject('runtimeFacts required when ready');
  } else if (profile !== null) {
    return reject('executionProfile must be null unless state is ready');
  } else if (o.runtimeFacts !== null) {
    return reject('runtimeFacts must be null unless state is ready');
  }

  return {
    ok: true,
    value: {
      protocolVersion: PROTOCOL_VERSION,
      buildIdentity: o.buildIdentity,
      workerGeneration: o.workerGeneration,
      state: state as WorkerState,
      executionProfile: (profile ?? null) as ComparedCore | null,
      runtimeFacts: o.runtimeFacts ?? null,
      singletonScope: scope,
    },
  };
}

export function encodeHandshakeClientHello(nonceC: string): string {
  return JSON.stringify({ nonce_c: nonceC } satisfies HandshakeClientHello);
}

export function encodeHandshakeServerProof(nonceS: string, proofS: string): string {
  return JSON.stringify({ nonce_s: nonceS, proof_s: proofS } satisfies HandshakeServerProof);
}

export function encodeHandshakeClientProof(proofC: string, pid: number, startTime: string): string {
  return JSON.stringify({ proof_c: proofC, pid, startTime } satisfies HandshakeClientProof);
}

export function encodeHealthObject(health: HealthObject): string {
  return JSON.stringify(health);
}

/* ------------------------------------------------------------------------- */
/* §4.4 — the pre-handshake capacity refusal (`busy`)                          */
/* ------------------------------------------------------------------------- */

/**
 * The supervisor's **typed** refusal at {@link MAX_PRE_HANDSHAKE_CONNECTIONS}: one
 * content-free frame written before the socket is destroyed.
 *
 * ## Why a refusal exists at all, when §4.4 otherwise forbids reason codes
 *
 * §4.4's *"one generic close, no distinguishing reason code"* governs the **handshake**: a
 * peer must not learn *why* its proof failed, because the differences are the oracle a
 * squatter would grind against. The cap refusal is a different fact and precedes the
 * handshake entirely — it is a statement about **this supervisor's own capacity**, made
 * before any peer-supplied byte has been read, and it discriminates nothing about the peer.
 *
 * It exists because the alternative was measured to be dangerous rather than merely lossy.
 * An accept-then-destroy at the cap reaches a client as `onClose` → `unreachable` →
 * `endpoint_unreachable`, which is a DD-10 repair trigger: a **live, healthy, serving**
 * supervisor at its cap presented to a new client exactly as a dead one, and the client's
 * repair actor could terminate it (the Stage-B audit's B-1, established by source trace).
 * One byte on the wire is what separates *"nothing is listening"* from *"something is
 * listening and cannot take you right now."*
 *
 * ## What it deliberately does not carry
 *
 * No count, no cap, no identity, no generation, no timing. `protocolVersion` and a closed
 * `kind` and nothing else — so the frame reveals only that a CP-063 supervisor answered,
 * which the endpoint's existence in `R/endpoint` already tells any reader of `R`.
 *
 * ## The parse is EXACT-shape, and that is the security-bearing part
 *
 * {@link isSupervisorBusy} answers `true` only for this exact object. A malformed or
 * partially-matching frame falls through to {@link parseHandshakeServerProof} and becomes
 * `proof_failed` — the repair-eligible classification. The direction matters: sloppy matching
 * would hand any peer that can write approximate JSON the one discovery outcome that is
 * **not** repair-eligible, which is how an endpoint squatter would make itself immortal.
 * Requiring the exact shape means a peer must be running this code to be believed.
 *
 * **Residual, stated rather than hidden.** A peer that *does* write this exact frame is not
 * repair-eligible, and it is the only unproven signal with that property (`starting` and
 * `draining` both require a completed possession proof). Reaching that state requires knowing
 * the current per-generation endpoint name, which is readable only from `R/endpoint` under
 * `R`'s current-user-only DACL — i.e. same-user capability, which the ratified stance
 * excludes. The exposure is bounded further by the client side: `endpoint_busy` is spent
 * against §4.7's shared one-reconnect budget and, in a post-election wait, against
 * `startWaitMs`; it stalls no call indefinitely.
 */
export const SUPERVISOR_BUSY_KIND = 'busy';

export interface SupervisorBusyFrame {
  readonly protocolVersion: string;
  readonly kind: typeof SUPERVISOR_BUSY_KIND;
}

const SUPERVISOR_BUSY_KEYS = ['kind', 'protocolVersion'] as const;

export function encodeSupervisorBusy(): string {
  return JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    kind: SUPERVISOR_BUSY_KIND,
  } satisfies SupervisorBusyFrame);
}

/**
 * Is this frame the exact §4.4 capacity refusal? Never throws for peer-supplied input.
 *
 * A version mismatch answers `false` rather than `true`: a frame this build cannot vouch for
 * must take the conservative (repair-eligible) path, not the protected one.
 */
export function isSupervisorBusy(json: string): boolean {
  const obj = parseStrictObject(json);
  if (!obj.ok) return false;
  if (exactKeys(obj.value, SUPERVISOR_BUSY_KEYS) !== null) return false;
  return obj.value.kind === SUPERVISOR_BUSY_KIND
    && obj.value.protocolVersion === PROTOCOL_VERSION;
}

/* ------------------------------------------------------------------------- */
/* The worker release gate — PINNED-PROVISIONAL (§4.11.1a, gated-start)        */
/* ------------------------------------------------------------------------- */

/**
 * The supervisor→worker **release** frame: the first frame a worker may ever receive.
 *
 * ## Why this frame exists at all
 *
 * §4.8a carries the worker protocol over **inherited stdio**, and §4.11.1a step 8 spawns the
 * worker **suspended** so no descendant can exist before the nesting does. Stage-A pass 6
 * measured those two requirements to be jointly unrealizable: the only custody-compatible
 * spawn path (`w32.spawnSuspended`) passes a zeroed `STARTUPINFOW` with `dwFlags = 0` and
 * `bInheritHandles = 0`, so a worker spawned through custody inherits **no stdio at all** and
 * can neither be heard nor addressed (evidence §21.2).
 *
 * The Principal's resolution is the **gated start**: spawn with `Bun.spawn` and piped stdio —
 * the transport A1 proved bitwise — then assign the child to the inner job and **read the
 * assignment back with `IsProcessInJob`** before releasing it with this frame. The worker
 * creates no process before `go`, so the window `CREATE_SUSPENDED` existed to close is closed
 * by the worker's own quiescence instead, and every descendant is still inside the inner job
 * from creation. That keeps inner-job death verification (`readJobProcessIds` → zero) sound.
 *
 * **The quiescence is asserted statically, not promised here.** A frame the worker chooses to
 * honour is a convention; what makes it a guarantee is that `worker.ts`'s module closure
 * provably reaches no process-creation API, with a seeded control that must fail. A comment
 * saying "the worker does not spawn" is worth nothing against a future import that does.
 *
 * ## PINNED-PROVISIONAL, and deliberately minimal
 *
 * `protocolVersion` is a real gate: a version-skewed supervisor must not release a worker it
 * cannot then speak to, and the check costs one comparison. `workerGeneration` is carried so
 * the worker can stamp its own response headers (§4.6 echoes the generation in **every**
 * response header, and before this frame the worker had no generation to report and emitted
 * JSON `null`), and so the host can discriminate a stale generation's late frames. It is
 * **recorded, not a gate**, on this boundary — the worker has no prior state to compare a
 * replayed value against, and claiming otherwise would be a control that cannot fail.
 *
 * ## The generation format is the PINNED one, and a second validator was a real defect
 *
 * The first version of this parser accepted `1-64 printable ASCII` for `workerGeneration` — a
 * bound invented here, for a field that already has a pinned predicate
 * ({@link isWorkerGeneration}: 32 lowercase hex, or null) used by every other frame in this
 * module. Two validators for one field name in one file is drift by construction, and it did
 * not stay theoretical: a worker released with a loose generation stamped that value into its
 * success headers, `parseResponseHeader` correctly rejected them, and A1's bitwise parity run
 * timed out with no response. The pinned predicate is reused below, and `null` is refused —
 * `null` means *no worker has started*, which cannot be true of a frame whose only purpose is
 * to start one.
 */
export const WORKER_RELEASE_KIND = 'go';

export interface WorkerReleaseFrame {
  readonly protocolVersion: string;
  readonly kind: typeof WORKER_RELEASE_KIND;
  readonly workerGeneration: string;
}

const WORKER_RELEASE_KEYS = ['kind', 'protocolVersion', 'workerGeneration'] as const;

export function encodeWorkerRelease(workerGeneration: string): string {
  return JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    kind: WORKER_RELEASE_KIND,
    workerGeneration,
  } satisfies WorkerReleaseFrame);
}

/**
 * Strict, like every other frame on this boundary: any missing, duplicate, extra or
 * ill-typed field is a refusal. A worker that accepted a loose release frame would be
 * released by a peer it had not actually agreed a protocol with.
 */
export function parseWorkerRelease(json: string): ParseResult<WorkerReleaseFrame> {
  const obj = parseStrictObject(json);
  if (!obj.ok) return obj;
  const keyError = exactKeys(obj.value, WORKER_RELEASE_KEYS);
  if (keyError !== null) return reject(keyError);

  if (obj.value.protocolVersion !== PROTOCOL_VERSION) return reject('protocolVersion mismatch');
  if (obj.value.kind !== WORKER_RELEASE_KIND) return reject('kind');

  // The PINNED predicate, not a second one. `null` is additionally refused: it means "no
  // worker has started", which a release frame contradicts by existing.
  const generation = obj.value.workerGeneration;
  if (generation === null || !isWorkerGeneration(generation)) {
    return reject('workerGeneration must be 32 lowercase hex characters');
  }

  return {
    ok: true,
    value: { protocolVersion: PROTOCOL_VERSION, kind: WORKER_RELEASE_KIND, workerGeneration: generation },
  };
}

/* ------------------------------------------------------------------------- */
/* Vector payload — bitwise, and alignment-safe                               */
/* ------------------------------------------------------------------------- */

/** CP-stm-121 PRIVATE Linux llama startup frames. Pure codecs: never import the
 * Linux native/bootstrap modules into this client-visible protocol closure.
 * A3 must accept guarded only for the current unreaped, unstopped, starting
 * Linux llama generation; independently re-read kernel guards/parent/scope,
 * prove any prior server dead, publish before GO, and revalidate after awaits. */
export const LINUX_SERVER_RELEASE_SCHEMA = 'sams.broker.linux-server-release/1' as const;
export const LINUX_SERVER_GUARDED_SCHEMA = 'sams.broker.linux-server-guarded/1' as const;
interface LinuxServerEnvelope {
  readonly workerGeneration: string;
  readonly bootId: string;
  readonly uid: number;
  readonly pidNamespace: { readonly device: string; readonly inode: string };
  readonly server: { readonly pid: number; readonly startTicks: string };
  /** Expected creating parent, not merely the PPID number. */
  readonly worker: { readonly pid: number; readonly startTicks: string };
}
export interface LinuxServerGoFrame extends LinuxServerEnvelope {
  readonly schema: typeof LINUX_SERVER_RELEASE_SCHEMA;
  readonly type: 'server_go';
}
export interface LinuxServerGuardedFrame extends LinuxServerEnvelope {
  readonly schema: typeof LINUX_SERVER_GUARDED_SCHEMA;
  readonly type: 'server_guarded';
  readonly guardPolicy: 'linux-x64-llama-server/1';
  readonly guards: { readonly parentDeathSignal: 9; readonly noNewPrivileges: true;
    readonly coreLimit: 1; readonly seccompFilters: number };
}
const SERVER_ENVELOPE_KEYS = ['schema', 'type', 'workerGeneration', 'bootId', 'uid', 'pidNamespace', 'server', 'worker'];
const serverObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const serverU64 = (v: unknown, zero = false): v is string => typeof v === 'string' && /^(0|[1-9]\d{0,19})$/.test(v)
  && (zero || v !== '0') && BigInt(v) <= 0xffffffffffffffffn;
function serverIdentity(v: unknown): boolean {
  return serverObject(v) && exactKeys(v, ['pid', 'startTicks']) === null && Number.isSafeInteger(v.pid)
    && (v.pid as number) > 0 && (v.pid as number) <= 0x7fffffff && serverU64(v.startTicks);
}
function parseServerFrame(text: string, guarded: boolean): LinuxServerGoFrame | LinuxServerGuardedFrame | null {
  if (Buffer.byteLength(text) > 2048) return null;
  const obj = parseStrictObject(text); if (!obj.ok) return null;
  const o = obj.value;
  if (exactKeys(o, [...SERVER_ENVELOPE_KEYS, ...(guarded ? ['guardPolicy', 'guards'] : [])]) !== null
    || o.schema !== (guarded ? LINUX_SERVER_GUARDED_SCHEMA : LINUX_SERVER_RELEASE_SCHEMA)
    || o.type !== (guarded ? 'server_guarded' : 'server_go')
    || typeof o.workerGeneration !== 'string' || !isWorkerGeneration(o.workerGeneration)
    || typeof o.bootId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(o.bootId)
    || !Number.isSafeInteger(o.uid) || (o.uid as number) < 0 || (o.uid as number) > 0xffffffff
    || !serverObject(o.pidNamespace) || exactKeys(o.pidNamespace, ['device', 'inode']) !== null
    || !serverU64(o.pidNamespace.device, true) || !serverU64(o.pidNamespace.inode)
    || !serverIdentity(o.server) || !serverIdentity(o.worker)) return null;
  if (guarded && (o.guardPolicy !== 'linux-x64-llama-server/1' || !serverObject(o.guards)
    || exactKeys(o.guards, ['parentDeathSignal', 'noNewPrivileges', 'coreLimit', 'seccompFilters']) !== null
    || o.guards.parentDeathSignal !== 9 || o.guards.noNewPrivileges !== true || o.guards.coreLimit !== 1
    || !Number.isSafeInteger(o.guards.seccompFilters) || (o.guards.seccompFilters as number) < 2)) return null;
  return o as unknown as LinuxServerGoFrame | LinuxServerGuardedFrame;
}
export function parseServerGuarded(text: string): LinuxServerGuardedFrame | null {
  return parseServerFrame(text, true) as LinuxServerGuardedFrame | null;
}
export function parseServerGo(text: string): LinuxServerGoFrame | null {
  return parseServerFrame(text, false) as LinuxServerGoFrame | null;
}
export function encodeServerGuarded(frame: LinuxServerGuardedFrame): string {
  const text = JSON.stringify(frame); if (!parseServerGuarded(text)) throw new Error('linux_server_guarded_invalid'); return text;
}
export function encodeServerGo(frame: LinuxServerGoFrame): string {
  const text = JSON.stringify(frame); if (!parseServerGo(text)) throw new Error('linux_server_go_invalid'); return text;
}
/** A go is permission for THIS attempt, not any valid identity/generation. */
export function serverGoMatches(go: LinuxServerGoFrame, expected: LinuxServerEnvelope): boolean {
  return go.workerGeneration === expected.workerGeneration && go.bootId === expected.bootId && go.uid === expected.uid
    && go.pidNamespace.device === expected.pidNamespace.device && go.pidNamespace.inode === expected.pidNamespace.inode
    && go.server.pid === expected.server.pid && go.server.startTicks === expected.server.startTicks
    && go.worker.pid === expected.worker.pid && go.worker.startTicks === expected.worker.startTicks;
}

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
export function encodeVectorPayload(vectors: readonly Float32Array[], dimensions = VECTOR_DIMENSIONS): Uint8Array {
  if (!HOST_IS_LITTLE_ENDIAN) throw new Error('big-endian host: §4.6 fixes little-endian Float32');
  const out = new Uint8Array(vectors.length * dimensions * FLOAT32_BYTES);
  let offset = 0;
  for (const v of vectors) {
    if (v.length !== dimensions) throw new Error(`vector length ${v.length} != ${dimensions}`);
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
  if (dimensions !== VECTOR_DIMENSIONS && dimensions !== 1024) return reject('dimensions');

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
/* §4.6's accepted-vector contract                                            */
/* ------------------------------------------------------------------------- */

/**
 * Tolerance for the L2-norm check, **pinned here because §4.6 requires one and names none.**
 *
 * §4.6: *"Before accepting vectors the client validates count, dimensions, componentwise
 * finiteness, and **L2 norm within tolerance**."* The clause is normative and the number is
 * not given, so this is a Stage-A pin to be recorded for Rev 38 rather than a measurement.
 *
 * **Derived, not guessed.** A unit vector stored as 768 Float32 components deviates from
 * exactly 1.0 only by accumulated representation error: roughly
 * `sqrt(768) × eps_f32 / 2 ≈ 27.7 × 6e-8 ≈ 1.7e-6`. The sum of squares below is accumulated
 * in float64, so it adds nothing material. `1e-3` therefore sits ~500× above the largest
 * error a correct implementation can produce, and far below anything a corrupted payload,
 * a wrong dtype, or a mis-strided read would yield. It is deliberately loose: this check
 * exists to catch garbage, and a tight bound would turn ordinary rounding into an outage.
 */
export const L2_NORM_TOLERANCE = 1e-3;

/**
 * §4.6's *"componentwise finiteness, and L2 norm within tolerance"*, as a pure predicate.
 *
 * Returns a content-free description of the first violation, or `null`. **No component value
 * ever appears in the message** — §9.1 item 10 puts vectors in the never-log set alongside
 * text and `T`, so a diagnostic that quoted the offending float would leak exactly what the
 * boundary exists to keep in.
 *
 * ## The norm check is conditional, and that conditionality is load-bearing
 *
 * It applies only when the profile declares `normalize: true`. Enforcing unit norm
 * unconditionally would be a bug rather than extra safety: §3.5.1 makes `normalize` part of
 * the compared core precisely because a profile may legitimately not normalize, and such a
 * profile's perfectly good vectors would then be rejected by a client that had decided all
 * embeddings are unit length. Finiteness, by contrast, is unconditional — no profile makes a
 * NaN acceptable.
 *
 * ## Why a zero vector is a violation rather than an edge case
 *
 * Under `normalize: true` a zero vector has norm 0 and fails. That is correct: normalization
 * cannot produce it, so its presence means the payload is not what the profile claims. It is
 * also the shape a mis-strided or truncated read most often produces, which is the failure
 * this check is really for.
 */
export function vectorContractViolation(
  vectors: readonly Float32Array[],
  profile: { readonly normalize: boolean; readonly dimensions?: number },
): string | null {
  // CP-stm-108 C9: the width is the producing profile's stored dimension (nomic 768, the 8B 1,024).
  const width = profile.dimensions ?? VECTOR_DIMENSIONS;
  for (let i = 0; i < vectors.length; i += 1) {
    const vector = vectors[i]!;
    if (vector.length !== width) {
      return `vector ${i}: ${vector.length} components, expected ${width}`;
    }

    let sumOfSquares = 0;
    for (let j = 0; j < vector.length; j += 1) {
      const component = vector[j]!;
      // Catches NaN and ±Infinity together. A NaN comparison is false against everything,
      // so an ordering test here would silently admit the exact value it exists to reject.
      if (!Number.isFinite(component)) return `vector ${i}: component ${j} is not finite`;
      sumOfSquares += component * component;
    }

    if (profile.normalize) {
      const norm = Math.sqrt(sumOfSquares);
      if (Math.abs(norm - 1) > L2_NORM_TOLERANCE) {
        // The norm is a scalar summary of the whole vector, not a component, so reporting its
        // deviation discloses nothing about the content.
        return `vector ${i}: L2 norm deviates by ${Math.abs(norm - 1).toExponential(2)}`;
      }
    }
  }
  return null;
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
/**
 * Permissively recover a `requestId` from a frame that FAILED strict parsing, for the sole
 * purpose of correlating the rejection back to the caller.
 *
 * This is deliberately not a parse and grants the frame nothing — the request is still
 * rejected as `invalid_request`. It exists because a rejection the peer cannot correlate is
 * indistinguishable from no answer at all.
 *
 * The recovered value is re-validated against §4.5's own bound (1–64 printable ASCII) before
 * it is echoed, so a malformed frame cannot use this path to reflect arbitrary bytes back
 * across the boundary.
 *
 * **It lives here rather than in `worker.ts`, and that placement is normative.** §7.2a
 * assigns this module *"strict parsing and bounds; original-ID correlation for recoverable
 * rejections"*. Both wire boundaries need it — §4.5 states the rule for the worker and §9.1
 * item 4 tests it at the client↔supervisor boundary — and `supervisor.ts` **cannot** import
 * `worker.ts` to get it: that module statically imports CP-062's health and guard modules,
 * which would place them in the supervisor's closure and fail §9.1 items 7 and 21's module
 * census. One implementation, in the module the CP names, is what keeps the two boundaries
 * from drifting apart.
 */
/**
 * The recovery pattern. **The character class is the whole correctness argument.**
 *
 * Stage A wrote `[\x20-\x7e]{1,64}`, and printable ASCII *includes* the quote (0x22) and the
 * backslash (0x5c). `{1,64}` is greedy, so on a frame whose `requestId` is followed by any
 * further string field the capture ran straight through the closing quote and backtracked to
 * a later one — recovering an id that was never sent. Measured live before this fix: a
 * 53-character corrupted id, a rejection the client could not correlate, and a waiter that
 * hung to its deadline. That is the precise failure §4.6 line 909 exists to prevent
 * (*"carries the rejected request's original, re-validated `requestId` whenever
 * recoverable ... never synthesize an ID"*), reached by a function written to satisfy it.
 *
 * It was green only because the one frame any test built put `requestId` last, where the
 * closing quote is the only quote left in range — a shape under which the defect is
 * unreachable. Nothing exercised `recoverRequestId` directly at all.
 *
 * `[\x20\x21\x23-\x5b\x5d-\x7e]` is printable ASCII minus exactly those two characters:
 * 0x20–0x21, then 0x23–0x5b (skipping `"`), then 0x5d–0x7e (skipping `\`).
 *
 * **Excluding the backslash is not incidental, and it fails SAFE.** An id legitimately
 * containing one arrives JSON-escaped as `\\`; the capture stops at that backslash, the next
 * character is not the required `"`, and the whole match fails — so this returns `null` and
 * §4.6 closes the connection rather than correlating against a truncated prefix. A silently
 * shortened id would be worse than none: it is a *wrong* correlation, which is the one
 * outcome the clause forbids. With both characters excluded the function has exactly two
 * outcomes — the exact original id, or `null`.
 */
const RECOVERABLE_REQUEST_ID = /"requestId"\s*:\s*"([\x20\x21\x23-\x5b\x5d-\x7e]{1,64})"/;

export function recoverRequestId(bytes: Uint8Array): string | null {
  // Lossy decoding is acceptable here and nowhere else: the frame is already rejected, and
  // the only question is which outstanding request to answer.
  const text = Buffer.from(bytes).toString('utf8').slice(0, 4096);
  const m = RECOVERABLE_REQUEST_ID.exec(text);
  if (m === null) return null;
  const recovered = m[1]!;
  // The re-validation this function's contract promises, as an ACTUAL step rather than a
  // property inferred from the pattern. Before B1 the comment above claimed the recovered
  // value was "re-validated against §4.5's own bound" and nothing re-validated it: the
  // regex's own class and `{1,64}` were the only bound, so a defect in the class was also a
  // defect in the validation, and the two could not fail independently. They now can.
  if (recovered.length < REQUEST_ID_MIN_CHARS) return null;
  if (recovered.length > REQUEST_ID_MAX_CHARS) return null;
  if (!isAsciiPrintable(recovered)) return null;
  return recovered;
}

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
