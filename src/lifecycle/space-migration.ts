/** CP-stm-108 C13 (§2.5.3 as amended by §12.2, §12.4, §12.5 S2): the generic family drain.
 *
 * Every unpurged non-nomic family is kept current: the consumer's active family, its retained family and an unparked
 * target. Nomic's legacy families keep their own drains, unchanged, for as long as they exist. One pass serves state
 * (lead vectors and complete piece sets of long entries, in the same pass), then files, then sessions.
 *
 * Claims: one unexpired claim per row (vector_family_work, fresh random claim_id, 10-minute expiry). A store, release
 * or failure changes a row only while it still carries the claimant's claim_id, checked in the same transaction as the
 * store, so a stale claimant can compute but never store. Text changes delete the claim through the family triggers.
 *
 * Failures (S2): any failed call while the realm is serving adds one attempt to each row of that call and backs the row
 * off (30 s × 2^(attempts − 1), at most 24 h); a row with two or more attempts is dispatched alone; a store or a text
 * change resets it. Only an input refusal (input_too_long) makes a row unembeddable. A realm that is not serving
 * (stream A returns no provider for the space) gets no dispatch and no attempt.
 *
 * Embedding goes through stream A's background provider for the space (spaceProviders) and CP-111's embedDrainBatch (refusal and item isolation), storing
 * through CP-106's storeVector. No transaction is held over an await.
 */
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { EmbeddingAttribution, EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { FILE_SOURCE_STATE_KEY, REQUIRED_FILE_LAYOUT_VERSION } from '../core/file-layout-schema.js';
import { embedDrainBatch, type InputRefusal } from '../embedding/drain-batch.js';
import { spaceProviders } from '../embedding/space-query.js';
import {
  consumerFamilies, currentPredicateSql, LEGACY_CONSUMER_TABLES, PIECE_THRESHOLD_UNITS, PIECES_CHUNKER_VERSION, VECTOR_CONSUMERS,
  type FamilyRole, type SpaceFamilySet, type VectorConsumer,
} from '../embedding/space-families.js';
import { splitBalancedSpans, type TextSpan } from '../embedding/text-spans.js';
import { vectorFamily } from '../embedding/vector-family.js';
import {
  admittedFamilyBindings, canStoreInto, inputFingerprint, spaceFromAttribution, storeVector, validNormalizedVector,
  type MeaningSkipReason,
} from '../embedding/vector-space.js';
import { fileSourceState } from '../files/source-state.js';

export const FAMILY_CLAIM_EXPIRY_MS = 10 * 60 * 1000;
export const FAMILY_BACKOFF_BASE_MS = 30_000;
export const FAMILY_BACKOFF_CAP_MS = 24 * 60 * 60 * 1000;
/** Texts per embedding call; an entry's lead and pieces are never split across calls. */
export const FAMILY_DRAIN_CALL_TEXTS = 32;
/** Rows a dispatch-alone row starts at (S2). */
export const FAMILY_ALONE_ATTEMPTS = 2;
const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');

export type SpaceProviderResolver = (spaceId: string) =>
  { readonly provider: EmbeddingProvider } | { readonly provider: null; readonly reason: MeaningSkipReason };
/** Stream A's per-space providers for this database's background work: the family drain and the pre-switch integrity
 * sample use the space's BACKGROUND provider (ISC 14014); the foreground provider serves questions (F3b). For nomic
 * both classes are the tool-layer provider itself, so nomic's path is unchanged. A throw reads as not serving. */
export function defaultSpaceProviderResolver(base: EmbeddingProvider | null): SpaceProviderResolver {
  return spaceId => {
    if (!base) return { provider: null, reason: 'binding_not_admitted' };
    try {
      const pair = spaceProviders(base, spaceId);
      return pair.background ? { provider: pair.background } : { provider: null, reason: pair.reason };
    } catch { return { provider: null, reason: 'binding_not_admitted' }; }
  };
}

export function familyBackoffMs(attempts: number): number {
  return Math.min(FAMILY_BACKOFF_CAP_MS, FAMILY_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export interface MaintainedFamily { readonly consumer: VectorConsumer; readonly role: FamilyRole; readonly set: SpaceFamilySet }
/** Non-nomic families this database keeps current: active, retained and unparked target, present and compiled. */
export function maintainedFamilies(db: Database, consumers: readonly VectorConsumer[] = VECTOR_CONSUMERS): MaintainedFamily[] {
  const out: MaintainedFamily[] = [];
  for (const consumer of consumers) {
    for (const family of consumerFamilies(db, consumer)) {
      if (family.legacy || !family.set || !family.present || family.parked) continue;
      out.push({ consumer, role: family.role, set: family.set });
    }
  }
  return out;
}

/** Next waiting retry or claim expiry, not a source-population count. The primary key bounds this read to the named tables.
 * `after` suppresses deadlines already served by this runtime's timed continuation, including gated/orphan rows. */
export function nextFamilyRetryAt(db: Database, tables: readonly string[], after: number): number | null {
  if (!tables.length) return null;
  return db.query<{ at: number | null }, [number, string, number]>(`SELECT min(due_at) AS at FROM (
      SELECT CASE state WHEN 'waiting' THEN retry_after WHEN 'claimed' THEN claimed_at + ? END AS due_at
      FROM vector_family_work WHERE vec_table IN (SELECT value FROM json_each(?)) AND state IN ('waiting','claimed')
    ) WHERE due_at > ?`).get(FAMILY_CLAIM_EXPIRY_MS, JSON.stringify(tables), after)?.at ?? null;
}

const blockedSql = (table: string, row: string) => `EXISTS (SELECT 1 FROM vector_family_work w WHERE w.vec_table='${table}'
  AND w.vec_rowid=${row} AND (w.state='unembeddable' OR (w.state='waiting' AND w.retry_after > $now)
  OR (w.state='claimed' AND w.claimed_at > $expired)))`;
const leadMissingSql = (lead: string, row: string) =>
  `NOT EXISTS (SELECT 1 FROM vector_provenance p WHERE p.vec_table='${lead}' AND p.vec_rowid=${row})`;

/** CP-111 barrier (§12.9): file fills wait for `ready` at the required layout version with the bound met. */
function fileSourceReady(db: Database): boolean {
  const source = fileSourceState(db, { verifySpans: false });
  return source.state === 'ready' && source.schema_available && source.layout_version === REQUIRED_FILE_LAYOUT_VERSION
    && source.exception_bound_ok;
}

function longUnits(content: string): boolean { return content.length > PIECE_THRESHOLD_UNITS; }

/** Rows of `family` a drain could claim now. Exact for leads, files and sessions; for state piece sets, rows whose UTF-8
 * size exceeds the threshold are checked in UTF-16 units (UTF-16 length lies between code points and UTF-8 bytes). */
export function familyPendingCount(db: Database, family: MaintainedFamily, now = Date.now()): number {
  const { set } = family;
  const params = { $now: now, $expired: now - FAMILY_CLAIM_EXPIRY_MS };
  if (family.consumer === 'files' && !fileSourceReady(db)) return 0;
  if (set.consumer !== 'state') {
    const current = vectorFamily(set.lead)!.currentRowidsSql;
    return db.query<{ n: number }, [typeof params]>(`SELECT count(*) AS n FROM (${current}) c
      WHERE ${leadMissingSql(set.lead, 'c.rowid')} AND NOT ${blockedSql(set.lead, 'c.rowid')}`).get(params)?.n ?? 0;
  }
  const leads = db.query<{ n: number }, [typeof params]>(`SELECT count(*) AS n FROM state_entries s WHERE s.type IN (${ACTIVE_TYPES})
    AND ${leadMissingSql(set.lead, 's.id')} AND NOT ${blockedSql(set.lead, 's.id')}`).get(params)?.n ?? 0;
  const candidates = db.query<{ content: string }, [typeof params]>(`SELECT s.content FROM state_entries s WHERE s.type IN (${ACTIVE_TYPES})
    AND length(CAST(s.content AS BLOB)) > ${PIECE_THRESHOLD_UNITS}
    AND NOT EXISTS (SELECT 1 FROM ${set.pieces} x WHERE x.entry_id=s.id) AND NOT ${blockedSql(set.pieces!, 's.id')}`).all(params);
  return leads + candidates.filter(row => longUnits(row.content)).length;
}

/** Drainable rows across every maintained family whose realm is serving; no model loads. */
export function spaceFamilyWork(db: Database, resolver: SpaceProviderResolver): number {
  let total = 0;
  try {
    for (const family of maintainedFamilies(db)) {
      if (!resolver(family.set.space.spaceId).provider) continue;
      total += familyPendingCount(db, family);
    }
  } catch (error) {
    samsDebug.warn('space-migration', 'family work count unavailable', { error: error instanceof Error ? error.message : String(error) });
  }
  return total;
}

// ─── Nudge-triggered work (CP-086 owner C8, F1) ──────────────────────────────
//
// A nudge (every switched session message and state write) must not count or sweep whole families: a full count probes
// every source row, so its cost grows with history. A nudge examines only rows that changed since a mark taken at the
// last full count, read from vector_coverage_log, which every writer's triggers fill (source rows inserted, deleted or
// re-queued; provenance stored or removed, including a text change's and a pending re-queue's removal; the state set's
// text changes and piece sets). Rows found still needing work stay tracked until they are current; due retries and
// expired claims come from vector_family_work. Population changes the log does not record (DDL such as a family created
// or dropped or a source table rebuilt, a consumer's roles, the file source's receipt: state, layout, scope) change the
// signature read with the mark, and a lost mark (pruned or replaced log), too many changes or a family that has started
// serving again make the caller count fully. File-source readiness the manifest decides alone (its exception bound or
// repair count, no receipt change) is not in the signature: a full count that found the source not ready makes the next
// count full once it is ready again, and file rows that change while it is not ready stay tracked. Full counts and
// sweeps stay at open, maintenance, recovery and the due pump.
// The log is only read here: nothing prunes, rewrites or adds to it.
//
// The same read gives nomic's pending rows for the nudge (C8 F1 terms 1-2): the retained nomic families of the
// producers that nudge (state, sessions), from the rows logged under their legacy ids (source inserts and every
// embedding_status change, so a re-queue or a released claim is logged again) and still-pending rows of earlier nudges.
//
// Accepted gaps (C8 F1 term 3; the fifth after the GPT audit). The first four change what a family needs without any log
// entry, the fifth is work for nomic's currency job, which nudge passes skip; each waits for the next full run: a later
// window's open, maintenance, a nomic recovery or due-pump run, or a full session-index run that admits:
// - a state entry whose type changes into an active type (type changes are not logged);
// - a claim another window releases without an attempt (the fresh work row is deleted; the source row is unchanged);
// - a withheld session certified by a real-time message: its older rows join the family (a catalog change only; the
//   message's own rows are logged, and a full session-index run that admits requests a full resume itself);
// - an 8B-unembeddable session row whose text changes while its nomic status is already pending (the content trigger
//   deletes the work row, there is no provenance to delete and the status does not change); a real-time change of the
//   message's own rows is covered by its own-row drain;
// - currency-job work a replaced message re-arms (GPT audit F3): deleting a member of a legacy nomic cohort parked as
//   veto_not_evaluable changes the cohort's membership, so the job would recheck it. The log entry carries no space or
//   basis and the provenance row that did is gone, so a nudge cannot tell that removal from any other without the cohort
//   scan the checkpoint's membership hash needs. Nudge passes skip the job, as an unswitched project's real-time path
//   always has (it never resumes the job per message); the cohort stays withheld until a full run rechecks it. With
//   sessions switched it is the retained (rollback) family, not the one searches read.

/** `read` in one read snapshot: a savepoint opens a deferred read transaction, and a WAL reader keeps the snapshot of its
 * first read until it ends. Inside a caller's transaction, that transaction's. */
function readSnapshot(db: Database, read: () => void): void {
  if (db.inTransaction) { read(); return; }
  db.exec('SAVEPOINT nudge_full_count');
  try { read(); db.exec('RELEASE nudge_full_count'); }
  catch (error) { try { db.exec('ROLLBACK TO nudge_full_count; RELEASE nudge_full_count'); } catch { /* connection failure */ } throw error; }
}

/** More log entries than this since the mark: count fully (a bulk change; a full count is then the cheaper read). */
export const NUDGE_LOG_LIMIT = 20_000;
/** More rows than this to examine for one family: count fully. */
export const NUDGE_ROW_LIMIT = 4_096;

interface LogPosition { readonly seq: number; readonly tag: number | null; readonly high: number | null }
/** The newest log entry and the log's AUTOINCREMENT high-water mark, as the coverage memo reads them. */
function logPosition(db: Database): LogPosition {
  const row = db.query<{ seq: number; tag: number }, []>('SELECT seq, tag FROM vector_coverage_log ORDER BY seq DESC LIMIT 1').get();
  const high = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='vector_coverage_log'").get()?.seq ?? null;
  return row ? { seq: row.seq, tag: row.tag, high } : { seq: 0, tag: null, high };
}
/** Entries after `from`, with the position after them; null when `from` no longer holds (its entry pruned or replaced,
 * or an empty log written since) or there are more than NUDGE_LOG_LIMIT. Primary-key reads of the new entries only. */
function logSince(db: Database, from: LogPosition): { rows: { t: string; r: number }[]; next: LogPosition } | null {
  if (from.seq > 0) {
    if (db.query<{ tag: number }, [number]>('SELECT tag FROM vector_coverage_log WHERE seq=?').get(from.seq)?.tag !== from.tag) return null;
  } else if (logPosition(db).high !== from.high) return null;
  const rows = db.query<{ seq: number; tag: number; t: string; r: number }, [number, number]>(`SELECT seq, tag, vec_table AS t,
    vec_rowid AS r FROM vector_coverage_log WHERE seq > ? ORDER BY seq LIMIT ?`).all(from.seq, NUDGE_LOG_LIMIT + 1);
  if (rows.length > NUDGE_LOG_LIMIT) return null;
  const last = rows.at(-1);
  return { rows, next: last ? { seq: last.seq, tag: last.tag, high: null } : from };
}
/** What decides family populations and roles beyond the logged rows. Three small reads. */
function populationSignature(db: Database): string {
  const schema = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()?.schema_version ?? null;
  const consumers = db.query<Record<string, unknown>, []>(`SELECT consumer, active_table, target_table, parked_at, retained_table,
    generation FROM vector_consumers ORDER BY consumer`).values();
  const files = db.query<Record<string, unknown>, [string]>(`SELECT json_extract(value,'$.state'), json_extract(value,'$.layout_version'),
    json_extract(value,'$.layout_generation'), json_extract(value,'$.scope_generation') FROM project_meta WHERE key=?`).values(FILE_SOURCE_STATE_KEY);
  return JSON.stringify([schema, consumers, files]);
}

const refusedSql = (table: string, row: string) => `EXISTS (SELECT 1 FROM vector_family_work w WHERE w.vec_table='${table}'
  AND w.vec_rowid=${row} AND w.state='unembeddable')`;
/** familyPendingCount's predicates for the given rows only: primary-key probes per row. `claimable` rows count now (as
 * familyPendingCount counts them); `needed` rows still need work but wait (a later retry or another claimant's live
 * claim) and stay tracked. Unembeddable keys need nothing further. */
function familyRows(db: Database, family: MaintainedFamily, ids: readonly number[], now: number):
  { count: number; claimable: number[]; needed: number[] } {
  const { set } = family;
  const params = { $now: now, $expired: now - FAMILY_CLAIM_EXPIRY_MS, $ids: JSON.stringify(ids) };
  const claimable: number[] = [], needed: number[] = [];
  let count = 0;
  if (set.consumer !== 'state') {
    const rows = db.query<{ id: number; blocked: number; refused: number }, [typeof params]>(`SELECT j.value AS id,
      ${blockedSql(set.lead, 'j.value')} AS blocked, ${refusedSql(set.lead, 'j.value')} AS refused
      FROM json_each($ids) j WHERE ${currentPredicateSql(set.consumer, 'j.value')} AND ${leadMissingSql(set.lead, 'j.value')}`).all(params);
    for (const row of rows) {
      if (row.refused) continue;
      needed.push(row.id);
      if (!row.blocked) { claimable.push(row.id); count++; }
    }
    return { count, claimable, needed };
  }
  const pieces = set.pieces!;
  const rows = db.query<{ id: number; content: string | null; need_lead: number; lead_blocked: number; lead_refused: number;
    no_pieces: number; pieces_blocked: number; pieces_refused: number }, [typeof params]>(`SELECT s.id,
      CASE WHEN length(CAST(s.content AS BLOB)) > ${PIECE_THRESHOLD_UNITS} THEN s.content END AS content,
      ${leadMissingSql(set.lead, 's.id')} AS need_lead, ${blockedSql(set.lead, 's.id')} AS lead_blocked, ${refusedSql(set.lead, 's.id')} AS lead_refused,
      NOT EXISTS (SELECT 1 FROM ${pieces} x WHERE x.entry_id=s.id) AS no_pieces, ${blockedSql(pieces, 's.id')} AS pieces_blocked,
      ${refusedSql(pieces, 's.id')} AS pieces_refused
    FROM state_entries s WHERE s.id IN (SELECT value FROM json_each($ids)) AND s.type IN (${ACTIVE_TYPES})`).all(params);
  for (const row of rows) {
    const lead = !!row.need_lead && !row.lead_refused;
    const piecesWanted = !!row.no_pieces && !row.pieces_refused && row.content !== null && longUnits(row.content);
    if (!lead && !piecesWanted) continue;
    needed.push(row.id);
    const n = (lead && !row.lead_blocked ? 1 : 0) + (piecesWanted && !row.pieces_blocked ? 1 : 0);
    if (n) { claimable.push(row.id); count += n; }
  }
  return { count, claimable, needed };
}
/** Nomic's pending predicates (embeddingDrainWork's), for the given rows only: primary-key lookups. */
function nomicPendingRows(db: Database, consumer: 'state' | 'sessions', ids: readonly number[]): number[] {
  if (!ids.length) return [];
  const sql = consumer === 'state'
    ? `SELECT s.id FROM state_entries s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.embedding_status='pending'
        AND s.invalid_at IS NULL AND s.type IN (${ACTIVE_TYPES})`
    : `SELECT e.id FROM session_message_embeddings e WHERE e.id IN (SELECT value FROM json_each(?)) AND e.embedding_status='pending'
        AND EXISTS (SELECT 1 FROM session_index_directories d WHERE d.session_id=e.session_id AND d.directory_key IS NOT NULL)`;
  return db.query<{ id: number }, [string]>(sql).all(JSON.stringify(ids)).map(row => row.id);
}
const NOMIC_NUDGE_CONSUMERS = ['state', 'sessions'] as const;
export type NomicNudgeRows = Readonly<Record<(typeof NOMIC_NUDGE_CONSUMERS)[number], readonly number[]>>;

/** Rows of the family's keys whose retry is due or whose claim expired: what a waiting row needs to be examined again. */
function dueRows(db: Database, set: SpaceFamilySet, now: number): number[] {
  return db.query<{ id: number }, [string, string, number, number]>(`SELECT vec_rowid AS id FROM vector_family_work
    WHERE vec_table IN (?, ?) AND ((state='waiting' AND retry_after <= ?) OR (state='claimed' AND claimed_at <= ?))`)
    .all(set.lead, set.pieces ?? set.lead, now, now - FAMILY_CLAIM_EXPIRY_MS).map(row => row.id);
}

export interface FamilyWorkTracker {
  /** Exactly spaceFamilyWork's count, after taking the mark (log position and population signature) it starts from, so a
   * change committed during the count is examined again by the next incremental count. */
  full(): number;
  /** The last full count completed without a caught error; not a claim that its snapshot is still current. */
  hasFullCount(): boolean;
  /** The same count over the rows that may have changed since the mark: logged since it, still tracked from an earlier
   * incremental count, or due a retry. null: no mark, or it no longer holds (see the section note); count fully. */
  incremental(): number | null;
  /** The rows the last incremental count found claimable in `consumer`'s families of these roles; undefined after a full
   * count (the drain sweeps). */
  rows(consumer: VectorConsumer, roles: readonly FamilyRole[]): number[] | undefined;
  /** Nomic's pending state and session rows the last incremental count found (the nudge's nomic work); undefined after
   * a full count. */
  nomic(): NomicNudgeRows | undefined;
}
export function createFamilyWorkTracker(db: Database, resolver: SpaceProviderResolver, clock: () => number = Date.now): FamilyWorkTracker {
  /** filesReady: the file source's readiness when the full count read the files family (null: no files family). */
  let mark: { position: LogPosition; signature: string; filesReady: boolean | null } | null = null;
  /** Lead → served at the last count. A family serving again after a look that found it not serving counts fully. */
  const served = new Map<string, boolean>();
  /** Lead → rows that still need work. */
  const tracked = new Map<string, Set<number>>();
  let last: { family: MaintainedFamily; claimable: number[] }[] | null = null;
  /** Nomic's pending rows (state entries, session rows) at the last incremental count; tracked until not pending. */
  let nomicRows: NomicNudgeRows | null = null;
  const warn = (error: unknown) => samsDebug.warn('space-migration', 'family work count unavailable', {
    error: error instanceof Error ? error.message : String(error) });
  return {
    full() {
      mark = null; last = null; nomicRows = null; served.clear(); tracked.clear();
      let total = 0;
      try {
        // One read snapshot for the mark and the count (GPT re-audit R1): the readiness saved is the readiness the files
        // count's gate read, though another connection changes the manifest between them. Writes committed after the
        // snapshot are after the mark's log position, as before. Synchronous reads only; no await inside.
        readSnapshot(db, () => {
          const taken = { position: logPosition(db), signature: populationSignature(db), filesReady: null as boolean | null };
          mark = taken;
          for (const family of maintainedFamilies(db)) {
            const serving = !!resolver(family.set.space.spaceId).provider;
            served.set(family.set.lead, serving);
            if (family.consumer === 'files' && taken.filesReady === null) taken.filesReady = fileSourceReady(db);
            if (serving) total += familyPendingCount(db, family);
          }
        });
      } catch (error) {
        // An incomplete count is no baseline (GPT audit F2): rows it did not count have no log entry after the mark, so a
        // mark kept here would let later nudges miss them. Without one the next count is full again.
        mark = null; served.clear();
        warn(error);
      }
      return total;
    },
    hasFullCount() { return mark !== null; },
    incremental() {
      if (!mark) return null;
      const now = clock();
      try {
        if (populationSignature(db) !== mark.signature) return null;
        // The full count found the file source not ready and counted no file work; it may be ready without a signature change.
        if (mark.filesReady === false && fileSourceReady(db)) return null;
        const log = logSince(db, mark.position);
        if (!log) return null;
        const families = maintainedFamilies(db);
        const byTable = new Map<string, MaintainedFamily[]>();
        const add = (table: string, family: MaintainedFamily) => byTable.set(table, [...(byTable.get(table) ?? []), family]);
        for (const family of families) {
          add(family.set.lead, family);
          if (family.set.pieces) add(family.set.pieces, family);
          add(LEGACY_CONSUMER_TABLES[family.consumer], family); // the source rows' own log entries (vcl_* triggers)
        }
        const changed = new Map<string, Set<number>>();
        const nomicChanged = { state: new Set<number>(nomicRows?.state ?? []), sessions: new Set<number>(nomicRows?.sessions ?? []) };
        for (const { t, r } of log.rows) {
          for (const family of byTable.get(t) ?? []) {
            let rows = changed.get(family.set.lead);
            if (!rows) changed.set(family.set.lead, rows = new Set());
            rows.add(r);
          }
          for (const consumer of NOMIC_NUDGE_CONSUMERS) if (t === LEGACY_CONSUMER_TABLES[consumer]) nomicChanged[consumer].add(r);
        }
        if (NOMIC_NUDGE_CONSUMERS.some(consumer => nomicChanged[consumer].size > NUDGE_ROW_LIMIT)) return null;
        const nextNomic: NomicNudgeRows = { state: nomicPendingRows(db, 'state', [...nomicChanged.state]),
          sessions: nomicPendingRows(db, 'sessions', [...nomicChanged.sessions]) };
        const counted: { family: MaintainedFamily; claimable: number[] }[] = [];
        const nextTracked = new Map<string, Set<number>>(), nextServed = new Map<string, boolean>();
        let total = 0;
        for (const family of families) {
          const lead = family.set.lead;
          const serving = !!resolver(family.set.space.spaceId).provider;
          if (serving && served.get(lead) !== true) return null; // serving again (or unknown to the mark): count fully
          nextServed.set(lead, serving);
          // Not serving: nothing to drain; the look records it, and serving again counts fully.
          if (!serving) continue;
          const rows = new Set<number>([...(tracked.get(lead) ?? []), ...(changed.get(lead) ?? []), ...dueRows(db, family.set, now)]);
          if (rows.size > NUDGE_ROW_LIMIT) return null;
          if (!rows.size) { counted.push({ family, claimable: [] }); continue; }
          // Files outside a ready source are not work yet (familyPendingCount's gate). Readiness can return without a
          // signature change, so the rows stay tracked until it does. Checked only when there are rows: it reads the manifest.
          if (family.consumer === 'files' && !fileSourceReady(db)) { nextTracked.set(lead, rows); counted.push({ family, claimable: [] }); continue; }
          const found = familyRows(db, family, [...rows], now);
          if (found.needed.length) nextTracked.set(lead, new Set(found.needed));
          counted.push({ family, claimable: found.claimable });
          total += found.count;
        }
        // Only a complete count advances the mark: an early return above leaves everything for the full count.
        mark.position = log.next;
        served.clear(); for (const [lead, serving] of nextServed) served.set(lead, serving);
        tracked.clear(); for (const [lead, rows] of nextTracked) tracked.set(lead, rows);
        last = counted;
        nomicRows = nextNomic;
        return total;
      } catch (error) { warn(error); return null; }
    },
    rows(consumer, roles) {
      if (!last) return undefined;
      const out = new Set<number>();
      for (const { family, claimable } of last) if (family.consumer === consumer && roles.includes(family.role)) for (const id of claimable) out.add(id);
      return [...out];
    },
    nomic() { return last ? nomicRows ?? undefined : undefined; },
  };
}

// ─── Pieces ────────────────────────────────────────────────────────────────

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export type PieceStoreResult = { stored: true } | { stored: false; reason: 'row_gone' | 'source_changed' | 'invalid_vector'
  | 'unknown_binding' | 'binding_not_admitted' | 'space_mismatch' | 'vector_write_failed' };
/** Publish one complete piece set atomically (one row), inside the caller's transaction. Refuses unless the entry still
 * holds exactly `content`, the spans are the balanced chunker's for it, and every piece vector is a valid produced
 * vector of the set's space. */
export function storePieceSet(db: Database, set: SpaceFamilySet, entryId: number, content: string,
  vectors: readonly (Float32Array | null)[], attributions: readonly (EmbeddingAttribution | null)[], mode: 'gpu' | 'cpu_only' = 'gpu'): PieceStoreResult {
  if (!set.pieces) return { stored: false, reason: 'vector_write_failed' };
  const row = db.query<{ content: string; type: string }, [number]>('SELECT content, type FROM state_entries WHERE id=?').get(entryId);
  if (!row || !(ENTRY_TYPES as readonly string[]).includes(row.type)) return { stored: false, reason: 'row_gone' };
  if (row.content !== content) return { stored: false, reason: 'source_changed' };
  const spans = splitBalancedSpans(content, PIECE_THRESHOLD_UNITS);
  if (spans.length < 2 || vectors.length !== spans.length || attributions.length !== spans.length) return { stored: false, reason: 'source_changed' };
  const dims = set.space.dimensions;
  const bytes = new Float32Array(spans.length * dims);
  let binding: string | null = null;
  for (let i = 0; i < spans.length; i++) {
    const vector = vectors[i], attribution = attributions[i];
    if (!validNormalizedVector(vector, dims)) return { stored: false, reason: 'invalid_vector' };
    if (!attribution?.binding) return { stored: false, reason: 'unknown_binding' };
    if (!admittedFamilyBindings(set.lead, mode).includes(attribution.binding)) return { stored: false, reason: 'binding_not_admitted' };
    const space = spaceFromAttribution(attribution, dims, set.space.modelId);
    if (!space) return { stored: false, reason: 'unknown_binding' };
    if (space.spaceId !== set.space.spaceId || (binding !== null && binding !== attribution.binding)) return { stored: false, reason: 'space_mismatch' };
    binding = attribution.binding;
    bytes.set(vector, i * dims);
  }
  const spanBytes = new Uint32Array(spans.length * 2);
  spans.forEach((span, i) => { spanBytes[2 * i] = span.start; spanBytes[2 * i + 1] = span.end; });
  try {
    db.query(`INSERT OR REPLACE INTO ${set.pieces}(entry_id,content_sha256,chunker_version,n,spans,vectors,space_id,execution_binding,made_at)
      VALUES (?,?,?,?,?,?,?,?,datetime('now'))`).run(entryId, sha256(content), PIECES_CHUNKER_VERSION, spans.length,
      new Uint8Array(spanBytes.buffer), new Uint8Array(bytes.buffer), set.space.spaceId, binding!);
    return { stored: true };
  } catch { return { stored: false, reason: 'vector_write_failed' }; }
}

// ─── The drain ─────────────────────────────────────────────────────────────

interface WorkKey { table: string; rowid: number; sha: string }
interface Item {
  rowid: number;
  /** Raw source text: the chunk (files/sessions) or the entry content (state). The provider applies the space's
   * document preparation (tq1); storeVector fingerprints the same preparation. */
  text: string;
  lead: boolean;
  /** State: the entry's balanced spans when its piece set is wanted. */
  spans: TextSpan[] | null;
  keys: WorkKey[];
  attempts: number;
}

export interface FamilyDrainOptions {
  readonly owner: string;
  readonly signal?: AbortSignal;
  readonly resolver?: SpaceProviderResolver;
  readonly consumers?: readonly VectorConsumer[];
  /** Inline producers: the consumer's active family only (§2.5.3). */
  readonly onlyActive?: boolean;
  /** Only families in these roles. The recovery runtime catches up the families searches read (active, retained)
   * before it fills targets, which nothing reads until they switch. */
  readonly roles?: readonly FamilyRole[];
  /** Restrict to these source rows (an inline producer's own new rows). */
  readonly rowIds?: readonly number[];
  /** Upper bound on embedding calls this drain run makes (default: until no claimable row remains). */
  readonly maxCalls?: number;
  readonly now?: () => number;
}
export interface FamilyDrainResult { embedded: number; calls: number; failedCalls: number; refused: number; interrupted: boolean }

const cursors = new WeakMap<Database, Map<string, number>>();
function cursorOf(db: Database, table: string): number { return cursors.get(db)?.get(table) ?? 0; }
function setCursor(db: Database, table: string, value: number): void {
  let map = cursors.get(db); if (!map) { map = new Map(); cursors.set(db, map); } map.set(table, value);
}

const CANDIDATES = 64;
/** The next claimable rows after this connection's cursor for the family (wrapping once), with their work keys. An
 * explicit row list ignores the cursor. A candidate page can hold only rows the SQL prefilter admits but the exact check
 * rejects (state rows over 2,048 UTF-8 bytes but not over 2,048 UTF-16 units, with a current lead; or a source no longer
 * current): such a page is not the end of the work, so paging continues past it (scope-2 audit S2-01). */
function nextItems(db: Database, family: MaintainedFamily, now: number, rowIds?: readonly number[]): Item[] {
  const { set } = family;
  const params = { $now: now, $expired: now - FAMILY_CLAIM_EXPIRY_MS, $after: 0, $ids: JSON.stringify(rowIds ?? []) };
  const scan = (after: number): { items: Item[]; full: boolean; last: number } => {
    params.$after = after;
    const items: Item[] = [];
    if (set.consumer === 'state') {
      const pieces = set.pieces!;
      const rows = db.query<{ id: number; content: string; need_lead: number; lead_blocked: number; no_pieces: number; pieces_blocked: number },
        [typeof params]>(`SELECT s.id, s.content, ${leadMissingSql(set.lead, 's.id')} AS need_lead, ${blockedSql(set.lead, 's.id')} AS lead_blocked,
          NOT EXISTS (SELECT 1 FROM ${pieces} x WHERE x.entry_id=s.id) AS no_pieces, ${blockedSql(pieces, 's.id')} AS pieces_blocked
        FROM state_entries s WHERE s.type IN (${ACTIVE_TYPES}) AND s.id > $after
          ${rowIds ? 'AND s.id IN (SELECT value FROM json_each($ids))' : ''}
          AND ((${leadMissingSql(set.lead, 's.id')} AND NOT ${blockedSql(set.lead, 's.id')})
            OR (length(CAST(s.content AS BLOB)) > ${PIECE_THRESHOLD_UNITS} AND NOT EXISTS (SELECT 1 FROM ${pieces} x WHERE x.entry_id=s.id)
              AND NOT ${blockedSql(pieces, 's.id')}))
        ORDER BY s.id LIMIT ${CANDIDATES}`).all(params);
      for (const row of rows) {
        if (!rowIds) setCursor(db, set.lead, row.id);
        const lead = !!row.need_lead && !row.lead_blocked;
        const wantPieces = !!row.no_pieces && !row.pieces_blocked && longUnits(row.content);
        if (!lead && !wantPieces) continue; // over the UTF-8 bound only: short in UTF-16 units, lead already current
        const keys: WorkKey[] = [];
        if (lead) keys.push({ table: set.lead, rowid: row.id, sha: inputFingerprint(row.content, set.space) });
        if (wantPieces) keys.push({ table: pieces, rowid: row.id, sha: sha256(row.content) });
        items.push({ rowid: row.id, text: row.content, lead, spans: wantPieces ? splitBalancedSpans(row.content, PIECE_THRESHOLD_UNITS) : null,
          keys, attempts: 0 });
      }
      return { items, full: rows.length === CANDIDATES, last: rows.at(-1)?.id ?? after };
    }
    const descriptor = vectorFamily(set.lead)!;
    const ids = db.query<{ id: number }, [typeof params]>(`SELECT c.rowid AS id FROM (${descriptor.currentRowidsSql}) c
      WHERE c.rowid > $after ${rowIds ? 'AND c.rowid IN (SELECT value FROM json_each($ids))' : ''}
        AND ${leadMissingSql(set.lead, 'c.rowid')} AND NOT ${blockedSql(set.lead, 'c.rowid')}
      ORDER BY c.rowid LIMIT ${CANDIDATES}`).all(params);
    for (const { id } of ids) {
      if (!rowIds) setCursor(db, set.lead, id);
      const source = descriptor.readSource(db, id);
      if (!source || source.retired || source.current === false) continue;
      items.push({ rowid: id, text: source.text, lead: true, spans: null,
        keys: [{ table: set.lead, rowid: id, sha: inputFingerprint(source.text, set.space) }], attempts: 0 });
    }
    return { items, full: ids.length === CANDIDATES, last: ids.at(-1)?.id ?? after };
  };
  /** Pages from `from` until a page yields work or no SQL candidates remain. */
  const sweep = (from: number): Item[] => {
    for (let after = from; ;) {
      const page = scan(after);
      if (page.items.length || !page.full) return page.items;
      after = page.last; // a page of rejected candidates only: page on past it
    }
  };
  if (rowIds) return sweep(0);
  const start = cursorOf(db, set.lead);
  let items = sweep(start);
  if (!items.length && start > 0) items = sweep(0);
  if (!items.length) setCursor(db, set.lead, 0);
  return items;
}

/** Claim every key of each item in one write transaction; an item not wholly claimed is given back unchanged. */
function claim(db: Database, items: Item[], claimId: string, owner: string, now: number): Item[] {
  const upsert = db.query<{ attempts: number }, [string, number, string, string, string, number, number, number]>(`
    INSERT INTO vector_family_work(vec_table,vec_rowid,input_sha256,claim_id,owner,claimed_at,attempts,retry_after,state,reason)
    VALUES (?1,?2,?3,?4,?5,?6,0,NULL,'claimed',NULL)
    ON CONFLICT(vec_table,vec_rowid) DO UPDATE SET input_sha256=excluded.input_sha256, claim_id=excluded.claim_id,
      owner=excluded.owner, claimed_at=excluded.claimed_at, state='claimed', reason=NULL
    WHERE (vector_family_work.state='waiting' AND vector_family_work.retry_after <= ?7)
       OR (vector_family_work.state='claimed' AND vector_family_work.claimed_at <= ?8)
    RETURNING attempts`);
  return db.transaction(() => {
    const claimed: Item[] = [];
    for (const item of items) {
      const got: number[] = [];
      for (const key of item.keys) {
        const row = upsert.get(key.table, key.rowid, key.sha, claimId, owner, now, now, now - FAMILY_CLAIM_EXPIRY_MS);
        if (!row) break;
        got.push(row.attempts);
      }
      if (got.length !== item.keys.length) { release(db, { ...item, keys: item.keys.slice(0, got.length) }, claimId); continue; }
      item.attempts = Math.max(0, ...got);
      claimed.push(item);
    }
    return claimed;
  }).immediate();
}

/** Give a claim back without counting an attempt (fresh rows vanish; others wait, claimable at once). */
function release(db: Database, item: Item, claimId: string): void {
  for (const key of item.keys) {
    db.query(`DELETE FROM vector_family_work WHERE vec_table=? AND vec_rowid=? AND claim_id=? AND state='claimed' AND attempts=0`)
      .run(key.table, key.rowid, claimId);
    db.query(`UPDATE vector_family_work SET state='waiting', claim_id=NULL, owner=NULL, claimed_at=NULL, retry_after=0
      WHERE vec_table=? AND vec_rowid=? AND claim_id=? AND state='claimed'`).run(key.table, key.rowid, claimId);
  }
}

/** The unembeddable mark's reason: the refusal itself (reason, limit, and the host's token count only when it has one). */
export function refusalReason(refusal: InputRefusal): string {
  return JSON.stringify({ reason: refusal.reason, limit: refusal.limit, ...(refusal.tokens !== undefined ? { tokens: refusal.tokens } : {}) });
}

function texts(item: Item): string[] {
  const out = item.lead ? [item.text] : [];
  for (const span of item.spans ?? []) out.push(item.text.slice(span.start, span.end));
  return out;
}

interface CallResult { vectors: readonly (Float32Array | null)[]; attributions: readonly (EmbeddingAttribution | null)[]; refused: readonly (InputRefusal | null)[] }

/** Fenced write of one call's results, in one transaction. A key is written only while it still carries this claim. */
function storeCall(db: Database, set: SpaceFamilySet, items: readonly Item[], call: CallResult, claimId: string,
  provider: EmbeddingProvider, now: number, interrupted = false): { embedded: number; refused: number } {
  const held = db.query<{ attempts: number }, [string, number, string]>(`SELECT attempts FROM vector_family_work
    WHERE vec_table=? AND vec_rowid=? AND claim_id=? AND state='claimed'`);
  const done = db.query<void, [string, number, string]>(`DELETE FROM vector_family_work WHERE vec_table=? AND vec_rowid=? AND claim_id=?`);
  const fail = db.query<void, [number, string, number, string]>(`UPDATE vector_family_work SET state='waiting', attempts=attempts+1,
    retry_after=?, claim_id=NULL, owner=NULL, claimed_at=NULL WHERE vec_table=? AND vec_rowid=? AND claim_id=? AND state='claimed'`);
  const refuse = db.query<void, [string, string, number, string]>(`UPDATE vector_family_work SET state='unembeddable', reason=?,
    retry_after=NULL, claim_id=NULL, owner=NULL, claimed_at=NULL WHERE vec_table=? AND vec_rowid=? AND claim_id=? AND state='claimed'`);
  const mode = provider.embeddingMode ?? 'gpu';
  let embedded = 0, refused = 0, at = 0;
  const failed = (key: WorkKey, attempts: number) => fail.run(now + familyBackoffMs(attempts + 1), key.table, key.rowid, claimId);
  /** One key's outcome: refusal, failure, or a store attempted only while the claim is held. */
  const settle = (key: WorkKey, vectorsOk: boolean, refusal: InputRefusal | null | undefined, store: () => { stored: boolean; reason?: string }) => {
    const claimRow = held.get(key.table, key.rowid, claimId);
    if (!claimRow) return; // stale claimant: a text change or a newer claim took the row
    if (refusal) { refuse.run(refusalReason(refusal), key.table, key.rowid, claimId); refused++; return; }
    // An interrupted call's missing vectors may be the interruption's: give those keys back without an attempt.
    if (!vectorsOk) { if (interrupted) release(db, { keys: [key] } as Item, claimId); else failed(key, claimRow.attempts); return; }
    const stored = store();
    if (stored.stored) { embedded++; done.run(key.table, key.rowid, claimId); return; }
    if (stored.reason === 'source_changed' || stored.reason === 'row_gone') { done.run(key.table, key.rowid, claimId); return; }
    failed(key, claimRow.attempts); // a produced vector this family cannot store counts as a failed call for the row
  };
  db.transaction(() => {
    for (const item of items) {
      const count = texts(item).length;
      const vectors = call.vectors.slice(at, at + count), attributions = call.attributions.slice(at, at + count);
      const refusals = call.refused.slice(at, at + count);
      at += count;
      if (item.lead) {
        const vector = vectors[0];
        settle(item.keys[0]!, !!vector, refusals[0], () => storeVector(db, { table: set.lead, rowid: item.rowid, sourceText: item.text,
          vector: new Float32Array(vector!), attribution: attributions[0], path: 'batch', replace: true, mode,
          dimensions: provider.dimensions, modelId: provider.modelId }));
      }
      if (item.spans) {
        const offset = item.lead ? 1 : 0;
        const pieceVectors = vectors.slice(offset);
        settle(item.keys[offset]!, pieceVectors.every(Boolean), refusals.slice(offset).find(Boolean),
          () => storePieceSet(db, set, item.rowid, item.text, pieceVectors, attributions.slice(offset), mode));
      }
    }
    // BEGIN IMMEDIATE (owner P2): the store takes the write lock before its first read (the fence check), waiting under
    // busy_timeout for another writer. In the deferred form the first write after that read could not wait: SQLite
    // failed it at once with SQLITE_BUSY while another window held the write lock, or SQLITE_BUSY_SNAPSHOT once another
    // commit had landed since the read. The transaction holds only this store: the provider call has already returned,
    // and nothing in it awaits.
  }).immediate();
  return { embedded, refused };
}

/** Rows with two or more attempts are dispatched alone (S2); the rest are packed up to the call size. */
function calls(items: readonly Item[]): Item[][] {
  const out: Item[][] = [];
  let current: Item[] = [], size = 0;
  for (const item of items) {
    const n = texts(item).length;
    if (item.attempts >= FAMILY_ALONE_ATTEMPTS) { out.push([item]); continue; }
    if (current.length && size + n > FAMILY_DRAIN_CALL_TEXTS) { out.push(current); current = []; size = 0; }
    current.push(item); size += n;
  }
  if (current.length) out.push(current);
  return out;
}

/** Fill and maintain the non-nomic families of `consumers`, in order state, files, sessions. */
export async function drainSpaceFamilies(db: Database, base: EmbeddingProvider | null,
  options: FamilyDrainOptions): Promise<FamilyDrainResult> {
  const result: FamilyDrainResult = { embedded: 0, calls: 0, failedCalls: 0, refused: 0, interrupted: false };
  const resolver = options.resolver ?? defaultSpaceProviderResolver(base);
  const clock = options.now ?? Date.now;
  const stopped = () => { if (options.signal?.aborted) result.interrupted = true; return result.interrupted; };
  const budget = () => options.maxCalls === undefined || result.calls < options.maxCalls;
  const wanted = (role: FamilyRole) => (!options.onlyActive || role === 'active') && (!options.roles || options.roles.includes(role));
  for (const family of maintainedFamilies(db, options.consumers).filter(f => wanted(f.role))) {
    if (stopped()) return result;
    const served = resolver(family.set.space.spaceId);
    if (!served.provider) continue; // not serving here: no dispatch, no attempt
    const provider = served.provider;
    if (!canStoreInto(db, family.set.lead, provider.embeddingMode ?? 'gpu').allowed) continue;
    if (family.consumer === 'files' && !fileSourceReady(db)) continue;
    /** Still this pass's work: the same table is still maintained here (present, not parked) in a role this drain takes.
     * Another window or a command can park a target, or purge a family, while a call is in flight (scope-2 audit S2-02). */
    const stillServed = () => maintainedFamilies(db, [family.consumer]).some(f => f.set.lead === family.set.lead && wanted(f.role));
    let serving = true;
    while (serving && budget() && stillServed()) {
      const now = clock();
      const items = nextItems(db, family, now, options.rowIds);
      if (!items.length) break;
      const claimId = randomUUID();
      const groups = calls(claim(db, items, claimId, options.owner, now));
      // groups[g..] are this batch's claims not yet settled. However the pass stops serving the family (interrupted,
      // over budget, parked or no longer maintained, the service failing, or any error after the claim, such as a store
      // whose transaction fails on a lock), the finally below gives them back at once without an attempt, fenced by
      // claim_id as stores are, so another window or the next pass can take them now rather than after expiry. A key a
      // committed store settled no longer carries this claim, so giving back a settled group changes nothing. A hard
      // kill or a closed connection cannot give back: those claims expire after FAMILY_CLAIM_EXPIRY_MS.
      let g = 0;
      try {
        for (; g < groups.length; g++) {
          if (stopped()) return result;
          if (!budget() || !stillServed()) { serving = false; break; }
          const group = groups[g]!;
          const embedded = await embedDrainBatch(provider, group.flatMap(texts), { signal: options.signal });
          if (stopped()) {
            // Keep what the call produced (a window closing gracefully loses no work); the rest goes back.
            try {
              const kept = storeCall(db, family.set, group, { vectors: embedded.vectors, attributions: embedded.attributions, refused: embedded.refused },
                claimId, provider, clock(), true);
              result.embedded += kept.embedded; result.refused += kept.refused;
            } catch { /* the connection is closing: the claims expire */ }
            g++;
            return result;
          }
          result.calls++;
          const call: CallResult = { vectors: embedded.vectors, attributions: embedded.attributions, refused: embedded.refused };
          if (call.vectors.some((vector, i) => !vector && !call.refused[i])) result.failedCalls++;
          // An in-flight call's results store under the claim's fence even if the family was parked meanwhile.
          const stored = storeCall(db, family.set, group, call, claimId, provider, clock());
          result.embedded += stored.embedded; result.refused += stored.refused;
          if (embedded.serviceFailure) {
            // The realm stopped serving: its recovery owns the next attempt.
            serving = false; g++;
            break;
          }
        }
      } finally {
        if (g < groups.length) {
          try { db.transaction(() => { for (const group of groups.slice(g)) for (const item of group) release(db, item, claimId); })(); }
          catch { /* the connection is closing: the claims expire */ }
        }
      }
    }
  }
  return result;
}
