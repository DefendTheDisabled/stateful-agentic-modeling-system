/**
 * CP-stm-087 A2: private capture and best-effort append of search/fetch observations (production design §3; BD7).
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:05-05:00
 *
 * Called by the native tool and MCP-bridge wrappers AFTER the original output (or error) is produced, after
 * ordinary Mode-3 logging and formatting. One caller-home event per accepted logical call, appended on the caller's
 * own write connection with one zero-wait lock attempt (BD10; no wait, no retry, no queue, no worker).
 * Any failure is nonfatal: the original output is returned unchanged and a content-free process-local loss is
 * counted. Observations record what was produced or requested — never use, cause or a semantic role.
 */
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { samsDebug } from '../core/debug.js';
import type { OwlSinkOut } from '../read/search.js';
import type { ScopeSpaceRecord } from '../core/scope-space.js';
import type { SearchOutput } from '../types.js';
import { tryBeginImmediate } from '../core/short-busy.js';
import { SEARCH_OBSERVATION_PAYLOAD_VERSION } from '../core/search-observation-schema.js';
import { FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION } from '../core/file-search-observation-schema.js';
import type { FileSearchOutput } from '../types.js';

/** Process-local, content-free counters known to THIS process only (sams_status reports them as such). */
export const searchObservationProcessCounters = { appended: 0, lost: 0, last_loss_code: null as string | null, degraded_reads: 0 };
export const fileSearchObservationProcessCounters = { appended: 0, lost: 0, last_loss_code: null as string | null };

export interface RootEvidence {
  method: 'host_parent_walk' | 'host_capability';
  status: 'root' | 'no_session' | 'session_missing' | 'missing_parent' | 'cycle' | 'depth_exhausted' | 'host_unavailable' | 'error';
  hops: number;
  chain: string[];
  error?: string;
}
const MAX_HOPS = 64;

export interface UnknownHostFact { status: 'unknown'; reason: string }
export interface ObservationHost {
  ancestry?: (sessionId: string | null) => { root: string | null; evidence: RootEvidence } | UnknownHostFact;
  outputLimits?: () => { lines: number; bytes: number } | UnknownHostFact;
}

/**
 * Root of the executor session from complete readonly host-parent evidence, in ONE statement (one snapshot).
 * Only a proven parent_id IS NULL is a root; missing, cyclic, failed or 64-hop-exhausted ancestry is unknown (null).
 */
export function resolveRootSession(sessionDb: Database | null, sessionId: string | null | undefined): { root: string | null; evidence: RootEvidence } {
  if (!sessionId) return { root: null, evidence: { method: 'host_parent_walk', status: 'no_session', hops: 0, chain: [] } };
  if (!sessionDb) return { root: null, evidence: { method: 'host_parent_walk', status: 'host_unavailable', hops: 0, chain: [] } };
  try {
    const rows = sessionDb.query<{ id: string; parent_id: string | null; depth: number }, [string, number]>(`
      WITH RECURSIVE chain(id, parent_id, depth) AS (
        SELECT id, parent_id, 0 FROM session WHERE id = ?1
        UNION ALL
        SELECT s.id, s.parent_id, chain.depth + 1 FROM session s JOIN chain ON s.id = chain.parent_id WHERE chain.depth < ?2
      ) SELECT id, parent_id, depth FROM chain ORDER BY depth`).all(sessionId, MAX_HOPS);
    const chain = rows.map(row => row.id);
    if (rows.length === 0) return { root: null, evidence: { method: 'host_parent_walk', status: 'session_missing', hops: 0, chain } };
    if (new Set(chain).size !== chain.length) return { root: null, evidence: { method: 'host_parent_walk', status: 'cycle', hops: rows.length - 1, chain } };
    const last = rows[rows.length - 1]!;
    if (last.parent_id === null) return { root: last.id, evidence: { method: 'host_parent_walk', status: 'root', hops: last.depth, chain } };
    const status = last.depth >= MAX_HOPS ? 'depth_exhausted' : 'missing_parent';
    return { root: null, evidence: { method: 'host_parent_walk', status, hops: last.depth, chain } };
  } catch (error) {
    return { root: null, evidence: { method: 'host_parent_walk', status: 'error', hops: 0, chain: [], error: error instanceof Error ? error.name : 'unknown' } };
  }
}

export interface ObservationRecord {
  kind: 'search' | 'fetch';
  ownerProjectUuid: string;
  executorSessionId: string | null;
  executorMessageId: string | null;
  observedAgentId: string | null;
  startedAtMs: number;
  producedAtMs: number | null;
  payload: Record<string, unknown>;
  /** CP-stm-099: the event's ID when the caller drew it before building its output (returned as `search_ref`). */
  observationId?: string;
  /** CP-stm-099: the host's tool-call ID, when the host supplies one. */
  hostCallId?: string | null;
}

/** Produced-output facts measured on the actual text returned to the host (after annotation and formatting). */
export function producedTextFacts(text: string, surface: 'native' | 'mcp_bridge' = 'native', outputLimits?: ObservationHost['outputLimits']): { utf8_bytes: number; lines: number; native_truncation: { lines: number; bytes: number } | null; serialization: string; output_limits?: UnknownHostFact } {
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  if (outputLimits) {
    const limits = outputLimits();
    return { utf8_bytes: Buffer.byteLength(text, 'utf8'), lines,
      native_truncation: 'status' in limits ? null : limits, serialization: 'returned_text',
      ...('status' in limits ? { output_limits: limits } : {}) };
  }
  // Known native threshold (OpenCode tool output: 2,000 lines or 50 KiB, head kept); provenance in search-output.ts.
  // The MCP bridge's transport serialization and any truncation threshold are unknown here: recorded as such.
  return surface === 'native'
    ? { utf8_bytes: Buffer.byteLength(text, 'utf8'), lines, native_truncation: { lines: 2000, bytes: 50 * 1024 }, serialization: 'returned_text' }
    : { utf8_bytes: Buffer.byteLength(text, 'utf8'), lines, native_truncation: null, serialization: 'json_stringify_of_handler_result' };
}

/** Best-effort read of the latest committed local event sequence (fetch watermark). Null when unavailable — never 0. */
export function readObservationWatermark(readDb: Database): number | null {
  try {
    const row = readDb.query<{ seq: number | null }, []>('SELECT MAX(event_seq) AS seq FROM search_observations').get();
    return row?.seq ?? null;
  } catch {
    return null;
  }
}

/**
 * Append one observation on the caller-home WRITE connection (Build decision BD10): the write lock is taken with ONE
 * zero-wait attempt (short-busy.ts restores the connection's own timeout immediately after BEGIN, as CP-086's
 * background writers do), so the call never waits on another writer; busy is a counted loss, never a retry or queue.
 * Event + counters + backup_change_counter commit atomically. Returns true when committed.
 *
 * Why not a separate connection (the design's ephemeral handle): measured on context-management, opening it costs
 * ~6 ms per call, and ANY other connection's commit makes SQLite discard this process's main-connection page cache
 * at its next read (WAL change detected), adding ~7 ms to the next search; a dedicated persistent handle keeps that
 * second cost. Appending on the same connection costs ~0.1 ms and leaves the cache intact.
 */
export function appendSearchObservation(db: Database, sessionDb: Database | null, record: ObservationRecord, ancestry?: ObservationHost['ancestry']): boolean {
  let inTransaction = false;
  try {
    const resolved = ancestry ? ancestry(record.executorSessionId) : resolveRootSession(sessionDb, record.executorSessionId);
    const { root, evidence } = 'status' in resolved
      ? { root: null, evidence: { method: 'host_capability', status: 'host_unavailable', hops: 0, chain: [], error: resolved.reason } }
      : resolved;
    const payloadJson = JSON.stringify(record.payload);
    const bytes = Buffer.byteLength(payloadJson, 'utf8');
    if (db.inTransaction) throw Object.assign(new Error('caller connection already in a transaction'), { code: 'in_transaction' });
    if (!tryBeginImmediate(db, 0)) throw Object.assign(new Error('write lock busy'), { code: 'SQLITE_BUSY' });
    inTransaction = true;
    db.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid, executor_session_id, executor_message_id,
        observed_agent_id, observed_agent_role, host_call_id, root_session_id, root_evidence_json, started_at_ms, produced_at_ms,
        payload_version, payload_json, stored_payload_bytes)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.observationId ?? randomUUID(), record.kind, record.ownerProjectUuid, record.executorSessionId, record.executorMessageId, record.observedAgentId,
      record.hostCallId ?? null, root, JSON.stringify(evidence), record.startedAtMs, record.producedAtMs, SEARCH_OBSERVATION_PAYLOAD_VERSION, payloadJson, bytes);
    const counted = db.query(`UPDATE search_observation_meta SET events = events + 1,
        searches = searches + (? = 'search'), fetches = fetches + (? = 'fetch'), payload_bytes = payload_bytes + ? WHERE id = 1`)
      .run(record.kind, record.kind, bytes).changes;
    if (counted !== 1) throw Object.assign(new Error('observation meta row missing'), { code: 'meta_missing' });
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");
    db.exec('COMMIT');
    inTransaction = false;
    searchObservationProcessCounters.appended++;
    return true;
  } catch (error) {
    if (inTransaction) { try { db.exec('ROLLBACK'); } catch { /* the loss below is the reported outcome */ } }
    searchObservationProcessCounters.lost++;
    const code = (error as { code?: unknown })?.code;
    searchObservationProcessCounters.last_loss_code = typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
    samsDebug.warn('tools', 'CP087 search observation not recorded', { code: searchObservationProcessCounters.last_loss_code });
    return false;
  }
}

/** Original request facts BEFORE normalization: which keys the caller supplied, and their values. */
export function originalRequest(args: unknown): { supplied_keys: string[]; values: Record<string, unknown> } {
  const values = args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
  return { supplied_keys: Object.keys(values), values };
}

/** Where and on whose behalf an observation is recorded. */
export interface ObservationSite extends ObservationHost {
  /** The caller-home WRITE connection. Null ⇒ not recordable (loss). */
  db: Database | null;
  sessionDb: Database | null;
  ownerProjectUuid: string;
  executorSessionId: string | null;
  executorMessageId: string | null;
  observedAgentId: string | null;
  /** 'native' | 'mcp_bridge': which wrapper produced the output (its truncation threshold differs). */
  surface: 'native' | 'mcp_bridge';
  /** CP-stm-099: the host's tool-call ID (native `ctx.callID`, read structurally); null when absent. */
  hostCallId?: string | null;
}

interface ObservedResultRow { entry_id: string; project_id: string; class?: string; overlays?: string[] }
interface TargetObservationLike {
  project_id: string;
  observation: null | {
    family: string; path: string; fallback: string | null; coverage_store: string | null; tokenized_rows: number | null;
    pending_rows: number | null; tokenize_ms: number | null; total_matches: number;
    page: Array<{ entry_id: string; rank: number; final_score: number; cosine: number | null; coverage: number | null; word_rank: number | null;
      meaning_rank: number | null; physical_word: boolean | null; physical_vector: boolean | null; trigger: boolean;
      /** CP-stm-114: the window that supplied the row's word score (OWL regimes only). */
      owl_window?: { kind: string; piece: number } }>;
  };
}

/**
 * CP-stm-099 (payload v2): what one presented search page displayed, prepared by the presenter. `rows` follow the
 * page's delivered rows by position (deferred rows are absent).
 */
export interface SearchPresentationFacts {
  /** CP-stm-120 M1 (payload v4): `displaced_for_lane` marks a row stepped down to make room for lane rows. */
  rows: ReadonlyArray<{ shown: 'full' | 'passages' | 'summary'; content_bytes: number; displayed_bytes: number; displaced_for_lane?: true }>;
  next_offset: number | null;
  read_output_max_bytes: number;
  read_full_text_max_bytes: number;
  shortened_to_passages: number;
  reduced_to_summary: number;
  deferred_to_next_page: number;
  /**
   * CP-stm-120 M1 (payload v4): ranked rows stepped down to make room for OWL lane rows (outside the OWL regimes absent).
   * `rows[].shown` gives each row's final form; the three counts above are the ranked fit's own steps.
   */
  displaced_for_lane?: number;
}

/**
 * CP-stm-114 (payload v3): what the OWL regime delivered beside the ranked rows, read from the rendered output rather
 * than from what the ranker selected. Holder-lane rows are recorded only here, with their own lane positions and spans,
 * never in `page`: `search_fetch_routes` reads `page` alone, so a holder is not indexed as a ranked position and a later
 * fetch of it implies no rank. (The view cannot carry a lane without DDL; `$.owl.lane.rows` holds the exposure.)
 */
export interface SearchOwlDelivery {
  /** The ranker's exact-route outcome for the call; 'none' = the query is not a covered literal, so the ordinary path ran. */
  exact: 'exact' | 'fallthrough' | 'none';
  lane: {
    /** Rows the lane may hold, the rows the ranker selected, and how many of those the rendered output holds. */
    size: number; selected: number; delivered: number; omitted: number;
    /** In the ranker's lane order; `lane_rank` is that position (1-based), `span` the matched piece's UTF-16 range. */
    rows: Array<{ lane: true; canonical_id: string; target: string; lane_rank: number; span: [number, number]; delivered: boolean;
      /** CP-stm-120 M1 (payload v4), delivered rows only: 'span' shows the whole span, 'excerpt' its opening (passage_partial). */
      form?: 'span' | 'excerpt';
      score: number; cos_eff: number; piece: number; pieces: number }>;
  };
  /** Per delivered ranked row, by position: the passage the page showed from an OWL window, else null. */
  pagePassages: ReadonlyArray<{ span: [number, number]; partial: boolean } | null>;
}

/**
 * CP-stm-120 M2 (payload v4): where one search call's time went, in milliseconds (two decimals). `query_vector_ms` is the
 * wait for query vectors (null: none requested); `rank_ms` the rest of the search (reads, scoring, every project's pass);
 * `present_ms` laying out the page and its text (null when no page was presented). The observation's own start-to-record
 * time also holds what none of these counts (session lookups, Mode 3 logging, the record itself).
 */
export interface SearchTiming { query_vector_ms: number | null; rank_ms: number; present_ms: number | null }
const ms2 = (value: number): number => Math.round(Math.max(0, value) * 100) / 100;
export function searchTiming(searchMs: number, queryVectorMs: number | undefined, presentMs: number | null): SearchTiming {
  return { query_vector_ms: queryVectorMs === undefined ? null : ms2(queryVectorMs), rank_ms: ms2(searchMs - (queryVectorMs ?? 0)),
    present_ms: presentMs === null ? null : ms2(presentMs) };
}

const isSpan = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'number';

/**
 * The OWL delivery facts of one call, from successful homes' sink and the presented rows (`page.value.results`):
 * lane rows are the rendered rows carrying `lane`, matched to the selected rows by project, entry ID and the whole span
 * (CP-stm-114 3.6's counting rule); every other rendered row is a ranked row, in page order. Null without a sink.
 */
export function owlDeliveryOf(sink: OwlSinkOut | null | undefined, rendered: readonly unknown[]): SearchOwlDelivery | null {
  if (!sink) return null;
  const shownLane = new Map<string, { span: [number, number]; partial: boolean }>();
  const pagePassages: Array<{ span: [number, number]; partial: boolean } | null> = [];
  for (const item of rendered) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.lane === 'string') {
      if (typeof row.entry_id === 'string' && isSpan(row.span)) {
        shownLane.set(`${typeof row.project_id === 'string' ? row.project_id : ''}|${row.entry_id}`, { span: row.span, partial: row.passage_partial === true });
      }
      continue;
    }
    pagePassages.push(isSpan(row.passage_span) ? { span: [row.passage_span[0], row.passage_span[1]], partial: row.passage_partial === true } : null);
  }
  const rows = sink.lane.map((l, index) => {
    const seen = shownLane.get(`${l.project_id}|${l.entry_id}`);
    const delivered = seen !== undefined && seen.span[0] === l.start && seen.span[1] === l.end;
    return { lane: true as const, canonical_id: l.entry_id, target: l.project_id, lane_rank: index + 1, span: [l.start, l.end] as [number, number],
      delivered, ...(delivered ? { form: seen!.partial ? 'excerpt' as const : 'span' as const } : {}),
      score: l.lambda, cos_eff: l.cos_eff, piece: l.best_piece, pieces: l.pieces };
  });
  const delivered = rows.filter(row => row.delivered).length;
  return { exact: sink.exact, lane: { size: sink.lane_size, selected: rows.length, delivered, omitted: rows.length - delivered, rows }, pagePassages };
}

/** Record one accepted logical sams_search (any route, including zero, exact, metadata, fallback and error). */
export function recordSearchObservation(site: ObservationSite, input: {
  args: unknown; effectiveMaxResults: number | null; family: string; route: string | null;
  targets: readonly TargetObservationLike[]; results: readonly ObservedResultRow[] | null; totalMatches: number | null;
  text: string | (() => string); errorCode: string | null; startedAtMs: number;
  /** CP-stm-099: the effective offset (0 on a route that ignores paging); ranks are absolute (offset + position). */
  effectiveOffset?: number;
  /** CP-stm-099: the presented page's display facts; absent on error responses. */
  presentation?: SearchPresentationFacts | null;
  /** CP-stm-099: the observation ID already returned to the caller as `search_ref`. */
  observationId?: string;
  /**
   * CP-stm-114 (payload v3): the regime the search selected for the call (a target that fell back to L1 says so in its own
   * record). Absent or null when the search never reached the ranker: the metadata, entry-ID and inactive-type routes.
   */
  regime?: string | null;
  /** Classified reason for the selected fallback; no query text, worker error text or timing is recorded. */
  regimeReason?: { readonly reason: string; readonly detail?: string };
  /** CP-stm-132 (payload v6): the call's scope-space record (SearchCallObservation.scope_space); project IDs and space IDs only. */
  scopeSpace?: ScopeSpaceRecord;
  /** An unreadable home's role/qualification metadata caused the disclosed non-8B default. */
  spaceMetadataUnavailable?: SearchOutput['space_metadata_unavailable'];
  /** CP-stm-114 (payload v3): the OWL delivery facts (`owlDeliveryOf`); absent on error responses and outside the OWL regimes. */
  owl?: SearchOwlDelivery | null;
  /** CP-stm-120 M2 (payload v4): where the call's time went (`searchTiming`); absent when the caller did not measure it. */
  timing?: SearchTiming | null;
}): boolean {
  return observeNonfatally(() => {
  const text = typeof input.text === 'function' ? input.text() : input.text;
  const offset = input.effectiveOffset ?? 0;
  const presented = input.errorCode === null ? input.presentation ?? null : null;
  const owl = input.errorCode === null ? input.owl ?? null : null;
  // Passage facts are positional: they apply only when they cover exactly the ranked rows recorded below.
  const passages = owl && owl.pagePassages.length === (input.results ?? []).length ? owl.pagePassages : null;
  const page = (input.results ?? []).map((row, index) => {
    const target = input.targets.find(t => t.project_id === row.project_id)?.observation ?? null;
    const own = target?.page.find(p => p.entry_id === row.entry_id) ?? null;
    const shown = presented?.rows[index];
    const passage = passages?.[index] ?? null;
    return { canonical_id: row.entry_id, target: row.project_id, rank: offset + index + 1,
      target_rank: own?.rank ?? null, final_score: own?.final_score ?? null, cosine: own?.cosine ?? null, coverage: own?.coverage ?? null,
      word_rank: own?.word_rank ?? null, meaning_rank: own?.meaning_rank ?? null, physical_word: own?.physical_word ?? null,
      physical_vector: own?.physical_vector ?? null, trigger: own?.trigger ?? null, class: row.class ?? null, overlays: row.overlays ?? null,
      ...(shown ? { shown: shown.shown, content_bytes: shown.content_bytes, displayed_bytes: shown.displayed_bytes,
        ...(shown.displaced_for_lane ? { displaced_for_lane: true } : {}) } : {}),
      ...(own?.owl_window ? { owl_window: own.owl_window } : {}),
      ...(passage ? { passage_span: passage.span, ...(passage.partial ? { passage_partial: true } : {}) } : {}) };
  });
  // Degraded read: a B2c target that could not use the word-match index (or fell back to L1).
  for (const t of input.targets) {
    const o = t.observation;
    if (o && ((o.family === 'b2c' && o.path === 'uncached' && o.coverage_store !== 'forced_uncached') || o.fallback !== null)) {
      searchObservationProcessCounters.degraded_reads++;
    }
  }
  const payload = {
    surface: site.surface,
    request: originalRequest(input.args),
    effective: { max_results: input.effectiveMaxResults, offset },
    family: input.family, route: input.route,
    ...(input.regime ? { regime: input.regime } : {}),
    ...(input.regimeReason ? { regime_reason: input.regimeReason } : {}),
    ...(input.scopeSpace ? { scope_space: input.scopeSpace } : {}),
    ...(input.spaceMetadataUnavailable?.length ? { space_metadata_unavailable: input.spaceMetadataUnavailable } : {}),
    targets: input.targets.map(t => ({ project_id: t.project_id, ...(t.observation ? { ...t.observation, page: undefined } : { observation: null }) })),
    // An error response listed nothing to the caller: its computed page is kept as undelivered evidence, outside `page`,
    // so search_fetch_routes never joins a fetch to a listing the caller did not receive (gate (g) M1-a, same rule).
    // The same rule keeps holder-lane rows out of `page` and in `owl.lane.rows` (CP-stm-114; SearchOwlDelivery).
    page: input.errorCode === null ? page : [], ...(input.errorCode === null ? {} : { undelivered_page: page }),
    total_matches: input.totalMatches,
    ...(presented ? {
      next_offset: presented.next_offset,
      presentation: { read_output_max_bytes: presented.read_output_max_bytes, read_full_text_max_bytes: presented.read_full_text_max_bytes,
        shortened_to_passages: presented.shortened_to_passages, reduced_to_summary: presented.reduced_to_summary,
        deferred_to_next_page: presented.deferred_to_next_page,
        ...(presented.displaced_for_lane !== undefined ? { displaced_for_lane: presented.displaced_for_lane } : {}) },
    } : {}),
    ...(owl ? { owl: { exact: owl.exact, lane: owl.lane } } : {}),
    // Null is recorded (ranking threw); absence means the caller did not measure.
    ...(input.timing !== undefined ? { timing: input.timing } : {}),
    produced: producedTextFacts(text, site.surface, site.outputLimits),
    error_code: input.errorCode,
  };
  if (!site.db) { searchObservationProcessCounters.lost++; searchObservationProcessCounters.last_loss_code = 'no_connection'; return false; }
  return appendSearchObservation(site.db, site.sessionDb, { kind: 'search', ownerProjectUuid: site.ownerProjectUuid,
    executorSessionId: site.executorSessionId, executorMessageId: site.executorMessageId, observedAgentId: site.observedAgentId,
    startedAtMs: input.startedAtMs, producedAtMs: Date.now(), payload, observationId: input.observationId, hostCallId: site.hostCallId ?? null }, site.ancestry);
  });
}

const CANONICAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[1-9][0-9]*$/;

/** Record one accepted logical sams_get_state: requested order and duplicates, identities, per-ID outcome, visibility. */
export function recordFetchObservation(site: ObservationSite, input: {
  args: unknown; entries: readonly Record<string, unknown>[] | null; watermark: number | null;
  text: string | (() => string); errorCode: string | null; startedAtMs: number;
  /**
   * CP-stm-099 (payload v2): which bytes of the lined result this call returned (`part` null when it returned the
   * whole result unchanged) and, per position of `entries`, how that entry's line overlaps them.
   */
  delivery?: {
    part: {
      start: number; end: number; total: number; restarted: boolean;
      /** The decoded `output_cursor` the call came with; null when absent or not recognised. */
      cursor_offset: number | null; cursor_fingerprint: string | null;
      next_fingerprint: string | null;
    } | null;
    inPart: ReadonlyArray<'whole' | 'begins' | 'continues' | 'ends' | 'not_in_part'>;
  } | null;
}): boolean {
  return observeNonfatally(() => {
  const ids = (input.args as { entry_ids?: unknown } | null)?.entry_ids;
  const requestedIds: string[] = Array.isArray(ids) ? ids.map(id => String(id)) : [];
  const produced = producedTextFacts(typeof input.text === 'function' ? input.text() : input.text, site.surface, site.outputLimits);
  // A single-line JSON output past the host's limit is cut: which entries survived is not known. The bridge has no
  // host truncation fact, so its output visibility is unknown.
  const outputVisible = produced.native_truncation !== null && produced.utf8_bytes <= produced.native_truncation.bytes
    && produced.lines <= produced.native_truncation.lines;
  const entries = input.entries;
  const failedEntry = (entry: Record<string, unknown> | null | undefined) => !entry || Object.prototype.hasOwnProperty.call(entry, 'error');
  // Positional outcomes need exactly one entry per requested ID (duplicates included); otherwise nothing is attributable.
  // A recorded error code means the tool's response was an error (gate (g) M1-a): entries an earlier internal read
  // obtained were not returned, so they cannot establish a return. The response decides the return facts.
  const responseFailed = input.errorCode !== null;
  const positional = !responseFailed && entries !== null && entries.length === requestedIds.length;
  const failures = positional ? entries.filter(failedEntry).length : null;
  const fetchStatus: 'all_returned' | 'partial' | 'failed' | 'incomplete' = responseFailed || entries === null ? 'failed'
    : !positional ? 'incomplete' : failures === 0 ? 'all_returned' : failures === entries.length ? 'failed' : 'partial';
  // CP-stm-087 §2 Part A2: "records, per ID, whether it was requested and whether it was returned; a truncated or partly
  // failed fetch counts as \"unknown\"". Production design §3: "Truncated/partial/serialization failure is unknown, not
  // non-use." So visibility is true only for a whole, untruncated fetch in which every requested ID was returned.
  const visible: true | 'unknown' = fetchStatus === 'all_returned' && outputVisible ? true : 'unknown';
  // Attempted identities stay evidenced even when nothing was returned: an aligned internal read still resolves them.
  const aligned = entries !== null && entries.length === requestedIds.length;
  // CP-stm-099: an entry's place in this call's returned bytes. 'whole' when the result was returned unchanged; null
  // when the response failed (a failed response returned no entries, so none is attributed).
  const inPartAt = (index: number): string | null => {
    if (responseFailed || !aligned) return null;
    if (!input.delivery || input.delivery.part === null) return 'whole';
    return input.delivery.inPart[index] ?? null;
  };
  const requested = requestedIds.map((id, index) => {
    const entry = aligned ? entries[index] : null;
    const failed = failedEntry(entry);
    const returnedId = !failed && typeof entry!.entry_id === 'string' ? entry!.entry_id as string : null;
    const inPart = inPartAt(index);
    return {
      requested: id,
      canonical_id: returnedId ?? (CANONICAL_ID.test(id) ? id : null),
      project: !failed && typeof entry!.project_id === 'string' ? entry!.project_id : null,
      outcome: !positional ? 'unknown' : failed ? 'error' : 'returned',
      in_part: inPart,
      // Visible only when the existing guards hold AND the entry is whole in this call's text (CP-stm-099 §5.4).
      returned_visible: visible === true && inPart === 'whole' ? true : 'unknown',
    };
  });
  const part = input.delivery?.part ?? null;
  const payload = { surface: site.surface, request: originalRequest(input.args), watermark_event_seq: input.watermark,
    fetch_status: fetchStatus, requested, produced, error_code: input.errorCode,
    output_part: part === null || responseFailed ? null
      : { start: part.start, end: part.end, total: part.total, restarted: part.restarted, cursor_offset: part.cursor_offset,
        cursor_fingerprint: part.cursor_fingerprint, next_fingerprint: part.next_fingerprint } };
  if (!site.db) { searchObservationProcessCounters.lost++; searchObservationProcessCounters.last_loss_code = 'no_connection'; return false; }
  return appendSearchObservation(site.db, site.sessionDb, { kind: 'fetch', ownerProjectUuid: site.ownerProjectUuid,
    executorSessionId: site.executorSessionId, executorMessageId: site.executorMessageId, observedAgentId: site.observedAgentId,
    startedAtMs: input.startedAtMs, producedAtMs: Date.now(), payload, hostCallId: site.hostCallId ?? null }, site.ancestry);
  });
}

/**
 * Gate (g) M1-b. A2 must never change a tool's outcome: every observation computation (site, request, output-size
 * serialization, payload, append) runs inside this boundary. A failure anywhere is a counted, content-free loss
 * (`prepare:<code>`); nothing is thrown back to the tool and no partial or fabricated event is written.
 */
export function observeNonfatally(record: () => boolean,
  counters: { lost: number; last_loss_code: string | null } = searchObservationProcessCounters): boolean {
  try { return record(); }
  catch (error) {
    counters.lost++;
    let code = 'unknown';
    try { code = observationErrorCode(error); } catch { /* code stays unknown */ }
    counters.last_loss_code = `prepare:${code}`;
    return false;
  }
}

/** CP-stm-113: same caller-connection/zero-wait transaction as A2, with strictly separate counters and population. */
export function appendFileSearchObservation(db: Database, sessionDb: Database | null, record: Omit<ObservationRecord, 'kind'>,
  ancestry?: ObservationHost['ancestry']): boolean {
  let inTransaction = false;
  try {
    const resolved = ancestry ? ancestry(record.executorSessionId) : resolveRootSession(sessionDb, record.executorSessionId);
    const { root, evidence } = 'status' in resolved
      ? { root: null, evidence: { method: 'host_capability', status: 'host_unavailable', hops: 0, chain: [], error: resolved.reason } }
      : resolved;
    const payload = JSON.stringify(record.payload), bytes = Buffer.byteLength(payload, 'utf8');
    if (db.inTransaction) throw Object.assign(new Error(), { code: 'in_transaction' });
    if (!tryBeginImmediate(db, 0)) throw Object.assign(new Error(), { code: 'SQLITE_BUSY' });
    inTransaction = true;
    db.query(`INSERT INTO file_search_observations(observation_id,owner_project_uuid,executor_session_id,
      executor_message_id,observed_agent_id,host_call_id,root_session_id,root_evidence_json,started_at_ms,
      produced_at_ms,payload_version,payload_json,stored_payload_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      record.observationId ?? randomUUID(), record.ownerProjectUuid, record.executorSessionId, record.executorMessageId,
      record.observedAgentId, record.hostCallId ?? null, root, JSON.stringify(evidence), record.startedAtMs,
      record.producedAtMs, FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION, payload, bytes);
    if (db.query(`UPDATE file_search_observation_meta SET events=events+1,payload_bytes=payload_bytes+? WHERE id=1`).run(bytes).changes !== 1) {
      throw Object.assign(new Error(), { code: 'meta_missing' });
    }
    db.exec("UPDATE project_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT),modified_at=datetime('now') WHERE key='backup_change_counter'");
    db.exec('COMMIT'); inTransaction = false;
    fileSearchObservationProcessCounters.appended++;
    return true;
  } catch (error) {
    if (inTransaction) { try { db.exec('ROLLBACK'); } catch { /* counted below */ } }
    fileSearchObservationProcessCounters.lost++;
    fileSearchObservationProcessCounters.last_loss_code = observationErrorCode(error);
    return false;
  }
}

/** Hash original chunks, not the presenter's smaller location rows. Hashes use UTF-8; lengths are UTF-16 units. */
export function recordFileSearchObservation(site: ObservationSite, input: {
  args: unknown; effectiveMaxResults: number; result: FileSearchOutput | null;
  presentation: { locations: number[]; residual: boolean; budget: number } | null;
  regime: Record<string, unknown>; text: string | (() => string); errorCode: string | null; startedAtMs: number;
}): boolean {
  return observeNonfatally(() => {
    const result = input.result;
    const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    const page = input.errorCode === null ? (result?.results ?? []).map((row, index) => ({
      rank: index + 1, project_id: row.project_id, file_path: row.file_path, line_start: row.line_start, line_end: row.line_end,
      source_start_utf16: row.source_start_utf16 ?? null, source_end_utf16: row.source_end_utf16 ?? null,
      section_heading_sha256: row.section_heading === null ? null : hash(row.section_heading),
      section_heading_units: row.section_heading?.length ?? 0,
      chunk_sha256: hash(row.chunk_content), chunk_units: row.chunk_content.length, score: row.score, match_type: row.match_type,
      shown: input.presentation?.locations.includes(index) ? 'location' : 'whole',
    })) : [];
    // Keep the closed source reasons, not free-form error text from the reader.
    const sources = result?.sources;
    const observedSources = sources?.not_searched ? { ...sources,
      not_searched: sources.not_searched.map(({ given, project_id, project, reason }) => ({ given, project_id, project, reason })),
    } : sources;
    const payload = { surface: site.surface, request: originalRequest(input.args), effective: { max_results: input.effectiveMaxResults },
       sources: observedSources ?? { mode: 'local' }, meaning_skipped: result?.meaning_skipped ?? null,
      semantic_unavailable: result?.semantic_unavailable ?? null, file_index: result?.file_index ?? null, page,
      total_matches: result?.total_matches ?? null, truncated: result?.truncated ?? null,
      presentation: input.errorCode === null ? input.presentation : null, regime: input.regime,
      produced: producedTextFacts(typeof input.text === 'function' ? input.text() : input.text, site.surface, site.outputLimits), error_code: input.errorCode };
    if (!site.db) {
      fileSearchObservationProcessCounters.lost++; fileSearchObservationProcessCounters.last_loss_code = 'no_connection'; return false;
    }
    return appendFileSearchObservation(site.db, site.sessionDb, { ownerProjectUuid: site.ownerProjectUuid,
      executorSessionId: site.executorSessionId, executorMessageId: site.executorMessageId, observedAgentId: site.observedAgentId,
      hostCallId: site.hostCallId, startedAtMs: input.startedAtMs, producedAtMs: Date.now(), payload }, site.ancestry);
  }, fileSearchObservationProcessCounters);
}

/** A stable, content-free error code for an observation (never a message or stack). */
export function observationErrorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
  return error instanceof Error ? error.name : 'unknown';
}
