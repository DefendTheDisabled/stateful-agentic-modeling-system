/**
 * Module 8 — V1/V2 Session-Pipeline Liveness Tripwire (migration S3).
 *
 * A plugin-internal defensive guard on SAMS's EXISTING opencode.db dependency.
 * It introduces no new dependency, subsystem, or deployment model — only a
 * liveness flag on SAMSPluginState plus a boot/first-session probe and a
 * shape-preserving degradation annotation on the session_* tools.
 *
 * WHAT IT GUARDS
 * SAMS reads OpenCode's legacy V1 tables (session/message/part) read-only. The
 * v1.17.11→V2 pipeline keeps those tables alive: a projector writes V1-compat
 * session/message/part FROM the EventV2 stream ALONGSIDE V2's own event-sourced
 * `session_message` table. The guarded failure is a FURTHER-future upstream that
 * REMOVES the V1-compat projector — at which point the MESSAGE layer freezes
 * (SAMS's `message`/`part` reads go stale) while V2 keeps advancing. The
 * message layer freezes before the session layer (session is the identity table,
 * referenced by every FK, so it is maintained longest), so the robust symptom is
 * MESSAGE-LAYER DIVERGENCE, not session-presence.
 *
 * DETECTOR
 * Compare V1 `message.MAX(time_created)` vs V2 `session_message.MAX(time_created)`.
 * Trip to `v2-suspected` when session_message is MATERIALLY newer than message
 * (V2 advancing while V1 is frozen), by a conservative margin.
 *
 * CONTROLLING INVARIANT — DORMANT AT THE PIN
 * At the v1.17.11 pin `message` advances (V1 live) and `session_message` is empty
 * OR co-advances via the projector, so message.MAX >= session_message.MAX (delta
 * ~0). The margin absorbs benign write-ordering skew. It must NEVER trip on live
 * V1. Getting dormancy robustly right matters more than catching every flip — the
 * detector fails toward "do not annotate."
 *
 * LIFECYCLE
 * This is a BOOT + FIRST-LIVE-SESSION assertion, NOT an always-on per-session
 * subsystem: a re-pin requires a process restart, so the pipeline state is fixed
 * per process. Probe once at init (I2) and reconfirm once at the first live
 * session (I4, when `session_message` would have advanced under a real flip),
 * then latch.
 *
 * V2 table identity (confirmed in the migration source):
 *   table `session_message`, column `time_created` (INTEGER, Unix epoch ms).
 *   — migration `core/src/session/sql.ts:119` (SessionMessageTable),
 *     `database/schema.gen.ts:170` (generated DDL),
 *     `core/src/session/projector.ts:198` (insertMessage write path).
 */

import { Database } from 'bun:sqlite';
import { samsDebug } from '../core/debug.js';

// ─── Types ──────────────────────────────────────────────────

export type SessionPipelineStatus = 'v1-live' | 'v2-suspected';

/**
 * Liveness signal held on SAMSPluginState (one per plugin process).
 *
 * `status`/`tripped` are the design's minimal core. `firstSessionChecked` and
 * `indexingSkipLogged` are one-shot operational throttles: the former gates the
 * I4 first-session reconfirm to run once, the latter gates the message-indexing
 * skip notice to log once (never per-part spam).
 */
export interface SessionPipelineState {
  /** Fail-safe default 'v1-live' (trust V1). Latches to 'v2-suspected'. */
  status: SessionPipelineStatus;
  /** One-shot guard for the loud v1-live→v2-suspected transition warn. */
  tripped: boolean;
  /** I4 throttle: first-live-session reconfirm runs exactly once per process. */
  firstSessionChecked: boolean;
  /** Indexing-skip throttle: the flip skip notice is logged once, not per-part. */
  indexingSkipLogged: boolean;
}

// ─── Constants ──────────────────────────────────────────────

/** V2 message-equivalent table + its latest-activity column (probe target). */
export const V2_MESSAGE_TABLE = 'session_message';
export const V1_MESSAGE_TABLE = 'message';
export const PIPELINE_TIME_COLUMN = 'time_created';

/**
 * Conservative divergence margin: trip only when session_message is newer than
 * message by MORE than this. At the pin both co-advance (delta ~0 < margin) so
 * benign write-ordering skew never trips; under a real flip `message` freezes and
 * the delta grows without bound. 5 minutes in ms.
 */
export const PIPELINE_DIVERGENCE_MARGIN_MS = 5 * 60 * 1000;

/** Degradation annotation text surfaced on session_* tool results when tripped. */
export const STALE_SESSION_WARNING = 'session data may be stale (V1/V2 pipeline divergence)';

// ─── State factory ──────────────────────────────────────────

export function createLivenessState(): SessionPipelineState {
  return {
    status: 'v1-live',
    tripped: false,
    firstSessionChecked: false,
    indexingSkipLogged: false,
  };
}

// ─── Pure detector (no DB — unit-testable) ─────────────────

/** Per-table read outcome for the divergence evaluation. */
export interface DivergenceInput {
  /** MAX(time_created) from `message`, or null when the table is empty. */
  v1MaxTs: number | null;
  /** MAX(time_created) from `session_message`, or null when the table is empty. */
  v2MaxTs: number | null;
  /** `message` table does not exist (V1-compat projection removed). */
  v1TableMissing: boolean;
  /** `session_message` table does not exist (pre-V2 world). */
  v2TableMissing: boolean;
  /** Divergence margin in ms (see PIPELINE_DIVERGENCE_MARGIN_MS). */
  marginMs: number;
}

/**
 * Decide the pipeline status from message-layer evidence. Pure — no DB, no clock.
 *
 * Dormancy-first: only two conditions yield 'v2-suspected' —
 *   1. `message` table is GONE (v1TableMissing) — the V1-compat projection has
 *      been removed; SAMS's message reads are dead. This is the guarded failure.
 *   2. Both tables present with data and session_message is newer than message by
 *      MORE than the margin — V2 advancing while V1 is frozen.
 * Every ambiguous state (session_message absent/empty, message present-but-empty)
 * returns 'v1-live' so the guard fails toward "do not annotate".
 */
export function evaluateDivergence(input: DivergenceInput): SessionPipelineStatus {
  const { v1MaxTs, v2MaxTs, v1TableMissing, v2TableMissing, marginMs } = input;

  // `message` removed = the guarded failure (V1-compat message projection dropped).
  if (v1TableMissing) return 'v2-suspected';
  // `session_message` absent = pre-V2 world → trust V1.
  if (v2TableMissing) return 'v1-live';
  // Need data on BOTH sides to compare. Any empty side → no divergence signal.
  if (v2MaxTs == null) return 'v1-live'; // no V2 activity
  if (v1MaxTs == null) return 'v1-live'; // message present but empty — ambiguous, stay dormant
  // Trip only on material POSITIVE divergence (V2 strictly newer beyond the margin).
  return v2MaxTs - v1MaxTs > marginMs ? 'v2-suspected' : 'v1-live';
}

// ─── DB probe (boot + first-session) ───────────────────────

type MaxTsError = null | 'missing' | 'busy' | 'unknown';
interface MaxTsResult {
  maxTs: number | null;
  error: MaxTsError;
}

/**
 * Read MAX(time_created) from a fixed table name (union-typed literal — never
 * agent input, so interpolation is safe). Distinguishes:
 *   - `missing` ("no such table") — a MEANINGFUL schema state, fed to the detector.
 *   - `busy` (locked/BUSY) — transient contention → NO SIGNAL (never trip).
 *   - `unknown` — any other error → NO SIGNAL (never trip).
 */
function queryMaxTs(sessionDb: Database, table: typeof V1_MESSAGE_TABLE | typeof V2_MESSAGE_TABLE): MaxTsResult {
  try {
    const row = sessionDb
      .query<{ maxTs: number | null }, []>(`SELECT MAX(${PIPELINE_TIME_COLUMN}) AS maxTs FROM ${table}`)
      .get();
    return { maxTs: row?.maxTs ?? null, error: null };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('no such table')) return { maxTs: null, error: 'missing' };
    if (msg.includes('locked') || msg.includes('busy')) return { maxTs: null, error: 'busy' };
    return { maxTs: null, error: 'unknown' };
  }
}

/**
 * Probe the message-layer divergence once and latch on trip (I2 boot + I4 first
 * session). Best-effort: any transient/unknown read error yields NO signal and
 * leaves the status untouched. Emits one loud warn on the v1-live→v2-suspected
 * transition. Idempotent after latch.
 *
 * @param pipeline mutable liveness state (SAMSPluginState.sessionPipeline)
 * @param sessionDb read-only OpenCode session DB handle
 */
export function probeSessionPipeline(pipeline: SessionPipelineState, sessionDb: Database): void {
  if (pipeline.status === 'v2-suspected') return; // latched — never re-evaluate

  const v1 = queryMaxTs(sessionDb, V1_MESSAGE_TABLE);
  const v2 = queryMaxTs(sessionDb, V2_MESSAGE_TABLE);

  const v1Transient = v1.error === 'busy' || v1.error === 'unknown';
  const v2Transient = v2.error === 'busy' || v2.error === 'unknown';
  const v1Missing = v1.error === 'missing';
  const v2Missing = v2.error === 'missing';
  // A definitive schema signal (a missing table) is NEVER masked by a transient error on the
  // OTHER side — otherwise a transient BUSY on session_message could silently swallow a real
  // `message`-missing trip (the exact failure the tripwire guards). Suppress only when NEITHER
  // table is missing and at least one side is transiently unreadable → no signal, keep status.
  if (!v1Missing && !v2Missing && (v1Transient || v2Transient)) return;

  const next = evaluateDivergence({
    v1MaxTs: v1.maxTs,
    v2MaxTs: v2.maxTs,
    v1TableMissing: v1Missing,
    v2TableMissing: v2Missing,
    marginMs: PIPELINE_DIVERGENCE_MARGIN_MS,
  });

  if (next === 'v2-suspected' && pipeline.status === 'v1-live') {
    pipeline.status = 'v2-suspected';
    pipeline.tripped = true;
    samsDebug.warn(
      'liveness',
      'Session pipeline divergence — V1 message layer appears frozen while V2 advances (v2-suspected)',
      {
        v1MaxTs: v1.maxTs,
        v2MaxTs: v2.maxTs,
        v1TableMissing: v1.error === 'missing',
        v2TableMissing: v2.error === 'missing',
        marginMs: PIPELINE_DIVERGENCE_MARGIN_MS,
      },
    );
  }
}

// ─── Degradation annotation (I5) ───────────────────────────

/** Envelope wrapping a session-tool payload when the pipeline is v2-suspected. */
export interface StaleEnvelope<T> {
  warning: string;
  stale_session_pipeline: true;
  data: T;
}

/**
 * Shape-preserving degradation annotation for session_* tool results.
 * - v1-live (or no pipeline): returns `payload` UNCHANGED — zero contract change,
 *   arrays stay arrays, objects stay objects.
 * - v2-suspected: wraps in a `{ warning, stale_session_pipeline, data }` envelope
 *   so the degradation is visible, not silent (and an empty V1 result cannot read
 *   as an authoritative "no data").
 */
export function annotateStale<T>(
  pipeline: SessionPipelineState | null | undefined,
  payload: T,
): T | StaleEnvelope<T> {
  if (!pipeline || pipeline.status !== 'v2-suspected') return payload;
  return { warning: STALE_SESSION_WARNING, stale_session_pipeline: true, data: payload };
}
