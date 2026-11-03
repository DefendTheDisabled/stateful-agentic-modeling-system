/**
 * CP-062 §7.4 / C-12 — the narrow operational-event log.
 *
 * Records availability transitions and coalesced CP-stm-106 query losses. It exists because the user
 * asked that transient, self-recovered failures be tracked *"in diagnostic
 * logs, not warranting a notification"* — so a stall that cleared before anyone
 * saw it still leaves a trace.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS NOT
 * ────────────────────────────────────────────────────────────────────────────
 * Not a general-purpose logger, and it does not modify the existing one. An
 * earlier proposal made `samsDebug`'s ERROR/WARN levels bypass the debug gate
 * at `core/debug.ts:106`; that was WITHDRAWN (DD-19). This module neither
 * reuses nor changes that gate or its write behaviour. It consumes only the
 * exported `SAMS_LOG_ROOT` (C-14) so XDG resolution is never duplicated.
 *
 * Not a Group-B incident record (§11.3 item 38): no table, no migration, no
 * delivery protocol, no attempt ledger, no reconciliation, no quarantine.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY THERE IS NO ROUTE FOR CALLER CONTENT
 * ────────────────────────────────────────────────────────────────────────────
 * Every field is a finite enumeration, an opaque machine identifier, or an
 * integer. There is no free-text field and no `Record<string, unknown>` spread,
 * so caller-supplied content has no route in — this is a structural property of
 * the input type, not a discipline the caller must observe (§11.3 item 41).
 *
 * ────────────────────────────────────────────────────────────────────────────
 * ALWAYS-ON, AND TOTAL
 * ────────────────────────────────────────────────────────────────────────────
 * Not debug-gated, because it is content-free by construction and its volume is
 * transition-bounded: an ordinary process writes ZERO records, and an affected
 * one writes as many as it has transitions (one, for a terminal fault). Because
 * degraded searches emit nothing, an unavailable realm produces no additional
 * write traffic however many searches run against it — the exact property the
 * rejected gate change would have destroyed.
 *
 * Every entry point is total: any failure to write, including rotation failure,
 * a full disk, or a permissions error, is absorbed silently and can never throw
 * into containment, the guard, or a caller.
 */

import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  EMBEDDING_OPLOG_FILENAME,
  EMBEDDING_OPLOG_MAX_BYTES,
  EMBEDDING_OPLOG_MAX_RECORD_BYTES,
} from '../constants.js';
import { SAMS_LOG_ROOT } from './debug.js';
import type {
  EmbeddingBrokerReason,
  EmbeddingClassifierSignalId,
  EmbeddingOperationPhase,
  EmbeddingUnavailableReason,
  QueryEmbeddingMissDetail,
} from '../types.js';

// ─── Closed event set (§7.4) ────────────────────────────────────────────────

/** Exactly three identifiers, mapping 1:1 onto §6.12's transitions. */
export type EmbeddingOperationalEvent =
  | 'embedding_unavailable_entered'
  | 'embedding_unavailable_escalated'
  | 'embedding_unavailable_cleared';

/**
 * The accepted-or-rejected outcome of a §6.12 transition attempt. `unchanged`
 * and `reset` are represented explicitly rather than by absence, so the mapping
 * below can be total over a closed domain with no default branch.
 */
export type EmbeddingAvailabilityTransition =
  | 'entered'
  | 'escalated'
  | 'unchanged'
  | 'cleared'
  | 'reset';

/** Closed field set. Every member is an enum, an opaque identifier, or an integer. */
export interface EmbeddingOperationalRecord {
  /** Process that produced the transition; historical rows may predate this field. */
  readonly pid: number;
  /** Transition timestamp, epoch ms. */
  readonly ts: number;
  readonly event: EmbeddingOperationalEvent;
  readonly reason: EmbeddingUnavailableReason;
  /** Present only on `escalated`. */
  readonly from_reason?: EmbeddingUnavailableReason;
  readonly phase: EmbeddingOperationPhase | null;
  readonly episode: number;
  /** Opaque realm-local operation identifier. */
  readonly op: number | null;
  /** Opaque realm-local generation identifier. */
  readonly gen: number | null;
  /** Present only where the reason is `terminal_device_loss`. */
  readonly classification?: EmbeddingClassifierSignalId;
  /** Broker-owned cause: nomic entry, or the additional space's entry and matching recovery. */
  readonly broker_reason?: EmbeddingBrokerReason;
  /** Additional-space health only; absent on nomic's original line form. */
  readonly space?: string;
}

export interface EmbeddingTransitionInput {
  readonly transition: EmbeddingAvailabilityTransition;
  readonly reason: EmbeddingUnavailableReason;
  readonly fromReason?: EmbeddingUnavailableReason | null;
  readonly phase?: EmbeddingOperationPhase | null;
  readonly episodeEpoch: number;
  readonly token?: number | null;
  readonly generation?: number | null;
  readonly classification?: EmbeddingClassifierSignalId | null;
  readonly brokerReason?: EmbeddingBrokerReason | null;
  /** Full opaque space identity, never document or caller content. */
  readonly spaceId?: string;
}

/**
 * Total transition → event mapping (§7.4).
 *
 * One record per ACCEPTED state change, zero for a rejected or unchanged one.
 * An escalation emits exactly one `escalated` record and NEVER a paired
 * `cleared` + `entered`, because a terminal classification and the
 * unavailability it causes are the SAME transition — the classifier signal
 * rides as a field rather than as a second event.
 *
 * `unchanged` covers both a repeat watchdog fire and any in-realm event after
 * terminal (terminal is absorbing; a later record would assert a transition
 * that did not occur). `reset` is test scaffolding and is not an operational
 * event.
 */
export function mapTransitionToEvent(
  transition: EmbeddingAvailabilityTransition,
): EmbeddingOperationalEvent | null {
  switch (transition) {
    case 'entered':
      return 'embedding_unavailable_entered';
    case 'escalated':
      return 'embedding_unavailable_escalated';
    case 'cleared':
      return 'embedding_unavailable_cleared';
    case 'unchanged':
      return null;
    case 'reset':
      return null;
  }
}

// ─── Frozen retention (§7.4 item 5) ─────────────────────────────────────────

interface OplogSeams {
  fileBytes: (path: string) => number;
  append: (path: string, data: string) => void;
  rotate: (from: string, to: string) => void;
  discard: (path: string) => void;
  ensureDir: (path: string) => void;
  now: () => number;
}

const defaultSeams: OplogSeams = {
  fileBytes: (path) => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  },
  append: (path, data) => {
    appendFileSync(path, data, { encoding: 'utf8' });
  },
  rotate: (from, to) => {
    renameSync(from, to);
  },
  discard: (path) => {
    rmSync(path, { force: true });
  },
  ensureDir: (path) => {
    mkdirSync(path, { recursive: true });
  },
  now: () => Date.now(),
};

let seams: OplogSeams = defaultSeams;

/**
 * Test-only seam installation, gated on the isolation harness marker so it is
 * unreachable in production. Not exported from `src/index.ts`.
 */
export function __setEmbeddingOplogSeamsForTests(
  overrides: Partial<OplogSeams> | null,
): void {
  if (process.env.SAMS_TEST_PROCESS !== '1') return;
  for (const pending of queryMisses.values()) clearTimeout(pending.timer);
  queryMisses.clear();
  seams = overrides === null ? defaultSeams : { ...defaultSeams, ...overrides };
}

export type QueryEmbeddingKind = 'sams_search' | 'file_search' | 'session_search' | 'start' | 'audn' | 'activation';
type WaitBucket = '<200ms' | '200ms-2s' | '2-10s' | '>=10s';
interface QueryMissBatch {
  started: number; count: number; details: Partial<Record<QueryEmbeddingMissDetail, number>>;
  waited: Partial<Record<WaitBucket, number>>; timer: ReturnType<typeof setTimeout>;
}
const queryMisses = new Map<QueryEmbeddingKind, QueryMissBatch>();

/** Flushes at most one buffered line per kind/window. Histograms preserve mixed misses without payload or clocks in outputs. */
export function flushQueryEmbeddingMisses(kind?: QueryEmbeddingKind): void {
  for (const [key, batch] of queryMisses) {
    if (kind !== undefined && key !== kind) continue;
    clearTimeout(batch.timer);
    queryMisses.delete(key);
    try {
      const json = JSON.stringify({ pid: process.pid, ts: seams.now(), event: 'query_embedding_missed',
        kind: key, count: batch.count, detail: batch.details, waited: batch.waited });
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > EMBEDDING_OPLOG_MAX_RECORD_BYTES) continue;
      const path = getEmbeddingOperationalLogPath();
      seams.ensureDir(SAMS_LOG_ROOT);
      if (seams.fileBytes(path) + bytes + 1 > EMBEDDING_OPLOG_MAX_BYTES) {
        try { seams.discard(rotatedPath()); } catch { /* best effort */ }
        seams.rotate(path, rotatedPath());
      }
      seams.append(path, `${json}\n`);
    } catch { /* Logging never changes a query outcome or an availability episode. */ }
  }
}

export function recordQueryEmbeddingMiss(kind: QueryEmbeddingKind, detail: QueryEmbeddingMissDetail, waitedMs: number): void {
  try {
    if (!['sams_search', 'file_search', 'session_search', 'start', 'audn', 'activation'].includes(kind)
      || !['service_starting', 'timeout', 'queue_full', 'refused', 'input_too_long'].includes(detail)) return;
    const now = seams.now();
    if (queryMisses.has(kind) && now - queryMisses.get(kind)!.started >= 60_000) flushQueryEmbeddingMisses(kind);
    let batch = queryMisses.get(kind);
    if (!batch) {
      const timer = setTimeout(() => flushQueryEmbeddingMisses(kind), 60_000);
      timer.unref?.(); // diagnostics do not keep an otherwise disposed process alive
      batch = { started: now, count: 0, details: {}, waited: {}, timer };
      queryMisses.set(kind, batch);
    }
    const bucket: WaitBucket = waitedMs < 200 ? '<200ms' : waitedMs < 2_000 ? '200ms-2s' : waitedMs < 10_000 ? '2-10s' : '>=10s';
    batch.count++;
    batch.details[detail] = (batch.details[detail] ?? 0) + 1;
    batch.waited[bucket] = (batch.waited[bucket] ?? 0) + 1;
  } catch { /* total, like recordAvailabilityTransition */ }
}

export function getEmbeddingOperationalLogPath(): string {
  return join(SAMS_LOG_ROOT, EMBEDDING_OPLOG_FILENAME);
}

function rotatedPath(): string {
  return `${getEmbeddingOperationalLogPath()}.1`;
}

function buildRecord(
  input: EmbeddingTransitionInput,
  event: EmbeddingOperationalEvent,
): EmbeddingOperationalRecord {
  // Constructed field by field from closed-typed inputs. Deliberately not a
  // spread of the input object: a spread would silently carry any extra key a
  // future caller attached, which is precisely the route that must not exist.
  const base = {
    pid: process.pid,
    ts: seams.now(),
    event,
    reason: input.reason,
    phase: input.phase ?? null,
    episode: input.episodeEpoch,
    op: input.token ?? null,
    gen: input.generation ?? null,
  } as EmbeddingOperationalRecord;

  const withFrom = event === 'embedding_unavailable_escalated' && input.fromReason
    ? { ...base, from_reason: input.fromReason }
    : base;

  const brokerOwned = input.reason === 'broker_unavailable'
    || input.reason === 'broker_composition_refused'
    || input.reason === 'broker_cannot_start';
  const withBrokerReason = brokerOwned && input.brokerReason
    ? { ...withFrom, broker_reason: input.brokerReason }
    : withFrom;

  const classified = input.reason === 'terminal_device_loss' && input.classification
    ? { ...withBrokerReason, classification: input.classification }
    : withBrokerReason;
  return input.spaceId && SPACE_ID.test(input.spaceId) ? { ...classified, space: input.spaceId } : classified;
}

/**
 * Records one availability transition, or nothing when the transition was
 * unchanged, rejected, post-terminal, or a test reset.
 *
 * Returns the event actually written, or null. Total: never throws.
 */
export function recordAvailabilityTransition(
  input: EmbeddingTransitionInput,
): EmbeddingOperationalEvent | null {
  try {
    const event = mapTransitionToEvent(input.transition);
    if (event === null) return null;

    const record = buildRecord(input, event);
    const json = JSON.stringify(record);
    const encodedRecordBytes = Buffer.byteLength(json, 'utf8');

    // Rejected, never truncated. A truncated record would be structurally
    // invalid and could corrupt the closed field set. Unreachable under the
    // present closed schema; the check exists so a future field addition fails
    // visibly rather than silently writing malformed lines.
    if (encodedRecordBytes > EMBEDDING_OPLOG_MAX_RECORD_BYTES) return null;

    const path = getEmbeddingOperationalLogPath();
    seams.ensureDir(SAMS_LOG_ROOT);

    // Rotation arithmetic is frozen and computed in BYTES, never JavaScript
    // string length, and is evaluated BEFORE the append. Testing
    // `current >= limit` alone is insufficient: it permits a final append that
    // overshoots the ceiling.
    //
    // SF-01 — DECIDED by DD-21, not open. The ceiling is exact PER PROCESS, not
    // globally: this is `stat → optional rename → append` with no cross-process
    // serialization, and every OpenCode process under one XDG config shares this
    // file, so two processes can both observe a pre-limit size and both append.
    //
    // What holds is the property §7.4 actually names — NO UNBOUNDED GROWTH. The
    // overshoot is bounded by (racing processes × 513 bytes) against a
    // 65,536-byte ceiling, and every process still rotates on its next write.
    //
    // DD-21 resolves this in favour of containment-path totality and
    // non-coordination; no production behaviour change is authorized. The
    // rationale is NOT that a lock would delay containment — by the time this
    // runs, §6.9 steps 1–10 have already completed and step 11 is strictly
    // downstream of them. The real hazard is narrower and worse: a SYNCHRONOUS
    // lock here would stall the model-owner event loop, the same loop whose
    // liveness the watchdog and transform depend on (§1.8 limit 4). A
    // non-blocking lock would instead silently drop records under contention,
    // breaking §7.4 item 6's unconditional totality.
    //
    // Nor is there a lock-free exact fix inside the frozen contract: appending
    // first and rotating after would bound the resting size, but §7.4 mandates
    // check-BEFORE-append and calls that alternative insufficient. Changing
    // which property wins would be a new CP decision, not an implementation
    // choice.
    const appendBytes = encodedRecordBytes + 1; // the '\n'
    const currentFileBytes = seams.fileBytes(path);
    if (currentFileBytes + appendBytes > EMBEDDING_OPLOG_MAX_BYTES) {
      // Exactly one generation of history: any existing `.1` is discarded.
      const previous = rotatedPath();
      try {
        seams.discard(previous);
      } catch {
        /* absorbed — rotation is best-effort */
      }
      seams.rotate(path, previous);
    }

    // UTF-8, one JSON object per line, '\n' terminator. No BOM, no CRLF.
    seams.append(path, `${json}\n`);
    return event;
  } catch {
    // Total under every write, rotation, and permission failure. This can never
    // throw into containment, the guard, or a caller.
    return null;
  }
}

// ─── CP-stm-108 §12.5 S3: one line per vector-family change ─────────────────

export type VectorSpaceChangeAction =
  | 'target_created' | 'target_parked' | 'target_resumed' | 'target_dropped'
  | 'switched' | 'retained_purged' | 'retained_kept' | 'pinned' | 'followed' | 'rolled_back' | 'families_cleared';
export type VectorSpaceChangeCause =
  | 'selection' | 'pin' | 'command' | 'retired' | 'backstop' | 'superseded' | 'rebuild' | 'restore';
export interface VectorSpaceChange {
  /** Opaque digest of the project database path (vector_consumers is per project; this log is per computer). */
  readonly project: string;
  readonly consumer: 'state' | 'files' | 'sessions';
  readonly action: VectorSpaceChangeAction;
  readonly cause: VectorSpaceChangeCause;
  /** Full space IDs (opaque identifiers) or a space label; null when the role was empty. */
  readonly from: string | null;
  readonly to: string | null;
  /** vector_consumers.generation after the change. */
  readonly generation: number;
  /** The command's --reason, or the registered-project/registry cause of a blocked nomic backstop. */
  readonly reason?: string;
}
const SPACE_ID = /^[A-Za-z0-9._\-/]{1,96}(@[0-9a-f]{16}|@legacy)?$/u;
/** One line per committed change or blocked nomic backstop. A command's `--reason` (pin, follow, rollback) is recorded in its line: S3 (12.5) made
 * this log the record that 2.14's vector_consumer_events was, and follow keeps the reason nowhere else. Control
 * characters are flattened and the reason is shortened, marked, to keep the line within the record limit. Total. */
export function recordVectorSpaceChange(change: VectorSpaceChange): void {
  try {
    const opaque = (value: string | null) => value === null || SPACE_ID.test(value) ? value : null;
    const base = { pid: process.pid, ts: seams.now(), event: 'vector_space_change',
      project: /^[0-9a-f]{16}$/u.test(change.project) ? change.project : null, consumer: change.consumer,
      action: change.action, cause: change.cause, from: opaque(change.from), to: opaque(change.to),
      generation: Number.isSafeInteger(change.generation) ? change.generation : null };
    let json = JSON.stringify(base);
    if (change.reason !== undefined) {
      const full = [...change.reason.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').trim()];
      let kept = full.length;
      json = JSON.stringify({ ...base, reason: full.join('') });
      while (Buffer.byteLength(json, 'utf8') > EMBEDDING_OPLOG_MAX_RECORD_BYTES && kept > 0) {
        kept = Math.floor(kept * 0.8);
        json = JSON.stringify({ ...base, reason: `${full.slice(0, kept).join('')}…`, reason_truncated: true });
      }
    }
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > EMBEDDING_OPLOG_MAX_RECORD_BYTES) return;
    const path = getEmbeddingOperationalLogPath();
    seams.ensureDir(SAMS_LOG_ROOT);
    if (seams.fileBytes(path) + bytes + 1 > EMBEDDING_OPLOG_MAX_BYTES) {
      try { seams.discard(rotatedPath()); } catch { /* best effort */ }
      seams.rotate(path, rotatedPath());
    }
    seams.append(path, `${json}\n`);
  } catch { /* total, like recordAvailabilityTransition */ }
}
