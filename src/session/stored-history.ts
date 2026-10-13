/**
 * CP-stm-078 §4.2, §4.5, §4.7 - what OpenCode's saved conversation holds for SAMS.
 *
 * Reads OpenCode's own session store (read-only) for three things, never the request array
 * (ICM may have compressed it) and never SAMS's process memory:
 *
 *  - SAMS's complete stored notices (record WITH its part; a partless record is never sent and
 *    does not count, CP-ocp-048 §3.2), with key, kind and position;
 *  - the latest completed native compaction and the saved messages OpenCode gives the model,
 *    mirroring `filterCompacted` (`OC/src/session/message-v2.ts`): everything when there is no
 *    completed compaction; otherwise from the compaction's user message, or from the retained
 *    tail's first message (`tail_start_id`) when that lies before it, to the end;
 *  - whether named carrier messages (tool-retrieval assistant messages) exist and are in view.
 *
 * Position is (time_created, id): OpenCode places `time_created` to keep history in order, and
 * message IDs do not sort chronologically across the 2026-08-14 wrap. A completed compaction is
 * a user message with a `compaction` part whose summary assistant finished without error.
 */

import type { Database } from 'bun:sqlite';

export const SAMS_NOTICE_PRODUCER = 'sams';

/** A position in saved history. */
export interface HistoryPosition {
  timeCreated: number;
  id: string;
}

/** One complete stored SAMS notice. */
export interface StoredSamsNotice extends HistoryPosition {
  key: string;
  kind: 'event' | 'context';
  inView: boolean;
}

/** Whether a start block is due, and the change monitor's bound (§4.2, §4.4). */
export interface StartPresence {
  /** A complete SAMS `kind: "context"` notice lies after the latest completed compaction. */
  present: boolean;
  /** Selection time (UTC ms) from the key of the session's earliest complete start; null if none. */
  boundMs: number | null;
  /**
   * The latest completed compaction's user message ID, or 'none'. Separates change-notice keys by
   * epoch. A due start in a session with a completed compaction is a start after native compaction
   * (§4.7: clear every unkeyed row), whether or not any start was ever stored; otherwise the session
   * is new, pre-existing or past an undone start (§4.2: clear only SAMS's request-only rows).
   */
  epochId: string;
}

export interface HistoryView {
  notices: StoredSamsNotice[];
  /** Key → in view, for complete SAMS notices (any kind). */
  noticeKeys: Map<string, { inView: boolean }>;
  /** Carrier message ID → in view, for carriers that exist in saved history. */
  carriers: Map<string, { inView: boolean }>;
  /** Latest completed compaction's user message, if any. */
  compaction: HistoryPosition | null;
  presence: StartPresence;
}

interface NoticeRow {
  id: string;
  time_created: number;
  notice_key: string | null;
  notice_kind: string | null;
}

interface CompactionRow {
  id: string;
  time_created: number;
  tail_start_id: string | null;
}

interface PositionRow {
  id: string;
  time_created: number;
}

const CARRIER_CHUNK = 400;

/** OpenCode `compareChronological` order: time, then raw id. */
function atOrAfter(a: HistoryPosition, b: HistoryPosition): boolean {
  if (a.timeCreated !== b.timeCreated) return a.timeCreated > b.timeCreated;
  return a.id >= b.id;
}

function strictlyAfter(a: HistoryPosition, b: HistoryPosition): boolean {
  if (a.timeCreated !== b.timeCreated) return a.timeCreated > b.timeCreated;
  return a.id > b.id;
}

/** `start:<selection ms>:<attempt>` → selection ms, or null when the key has another form. */
export function parseStartSelectionMs(key: string): number | null {
  const match = /^start:(\d{1,16}):/u.exec(key);
  if (!match) return null;
  const ms = Number(match[1]);
  return Number.isSafeInteger(ms) ? ms : null;
}

/**
 * Read the session's saved history as it bears on SAMS. Throws on a read error; callers treat
 * that as "unavailable", never as an empty history.
 */
export function readHistoryView(
  sessionDb: Database,
  sessionId: string,
  carrierIds: readonly string[] = [],
): HistoryView {
  const compactionRow = readLatestCompletedCompaction(sessionDb, sessionId);
  const compaction: HistoryPosition | null = compactionRow
    ? { timeCreated: compactionRow.time_created, id: compactionRow.id }
    : null;
  const cutoff = compactionRow ? resolveViewCutoff(sessionDb, sessionId, compactionRow) : null;
  const inView = (pos: HistoryPosition) => cutoff === null || atOrAfter(pos, cutoff);

  const noticeRows = sessionDb.query<NoticeRow, [string, string]>(`
    SELECT m.id AS id,
           m.time_created AS time_created,
           json_extract(m.data, '$.notice.key') AS notice_key,
           json_extract(m.data, '$.notice.kind') AS notice_kind
    FROM message m
    WHERE m.session_id = ?
      AND json_extract(m.data, '$.role') = 'user'
      AND json_extract(m.data, '$.notice.producer') = ?
      AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id)
    ORDER BY m.time_created ASC, m.id ASC
  `).all(sessionId, SAMS_NOTICE_PRODUCER);

  const notices: StoredSamsNotice[] = [];
  const noticeKeys = new Map<string, { inView: boolean }>();
  for (const row of noticeRows) {
    if (typeof row.notice_key !== 'string' || row.notice_key.length === 0) continue;
    const position = { timeCreated: Number(row.time_created), id: row.id };
    const notice: StoredSamsNotice = {
      ...position,
      key: row.notice_key,
      kind: row.notice_kind === 'context' ? 'context' : 'event',
      inView: inView(position),
    };
    notices.push(notice);
    const prior = noticeKeys.get(notice.key);
    noticeKeys.set(notice.key, { inView: (prior?.inView ?? false) || notice.inView });
  }

  const carriers = new Map<string, { inView: boolean }>();
  const uniqueCarriers = [...new Set(carrierIds.filter(id => typeof id === 'string' && id.length > 0))];
  for (let i = 0; i < uniqueCarriers.length; i += CARRIER_CHUNK) {
    const chunk = uniqueCarriers.slice(i, i + CARRIER_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = sessionDb.query<PositionRow, string[]>(
      `SELECT id, time_created FROM message WHERE session_id = ? AND id IN (${placeholders})`,
    ).all(sessionId, ...chunk);
    for (const row of rows) {
      carriers.set(row.id, { inView: inView({ timeCreated: Number(row.time_created), id: row.id }) });
    }
  }

  const starts = notices.filter(n => n.kind === 'context');
  const present = compaction === null
    ? starts.length > 0
    : starts.some(start => strictlyAfter(start, compaction));
  let boundMs: number | null = null;
  for (const start of starts) {
    const ms = parseStartSelectionMs(start.key);
    if (ms !== null) { boundMs = ms; break; }
  }

  return {
    notices,
    noticeKeys,
    carriers,
    compaction,
    presence: { present, boundMs, epochId: compaction?.id ?? 'none' },
  };
}

/**
 * The latest completed native compaction's user message, newest by position. As in OpenCode's
 * `filterCompacted`, which walks newest-first and recognises a compaction only after it has seen
 * its finished summary, the summary must sort after its parent by `(time_created, id)`.
 */
function readLatestCompletedCompaction(sessionDb: Database, sessionId: string): CompactionRow | null {
  const row = sessionDb.query<CompactionRow, [string]>(`
    SELECT u.id AS id,
           u.time_created AS time_created,
           (SELECT json_extract(cp.data, '$.tail_start_id')
              FROM part cp
             WHERE cp.message_id = u.id AND json_extract(cp.data, '$.type') = 'compaction'
             ORDER BY cp.id LIMIT 1) AS tail_start_id
    FROM message u
    WHERE u.session_id = ?1
      AND json_extract(u.data, '$.role') = 'user'
      AND EXISTS (SELECT 1 FROM part cp
                   WHERE cp.message_id = u.id AND json_extract(cp.data, '$.type') = 'compaction')
      AND EXISTS (SELECT 1 FROM message a
                   WHERE a.session_id = ?1
                     AND json_extract(a.data, '$.role') = 'assistant'
                     AND json_extract(a.data, '$.parentID') = u.id
                     AND COALESCE(json_extract(a.data, '$.summary'), 0) NOT IN (0, '')
                     AND COALESCE(json_extract(a.data, '$.finish'), '') <> ''
                     AND json_extract(a.data, '$.error') IS NULL
                     AND (a.time_created > u.time_created
                          OR (a.time_created = u.time_created AND a.id > u.id)))
    ORDER BY u.time_created DESC, u.id DESC
    LIMIT 1
  `).get(sessionId);
  return row ? { id: row.id, time_created: Number(row.time_created), tail_start_id: row.tail_start_id } : null;
}

/**
 * Where the model's view starts. `filterCompacted` walks newest-first: at the compaction it
 * stops, or, with `tail_start_id`, keeps walking until it reaches that message; if it never
 * does (missing, or newer than the compaction) it keeps everything.
 */
function resolveViewCutoff(sessionDb: Database, sessionId: string, compaction: CompactionRow): HistoryPosition | null {
  const compactionPos = { timeCreated: compaction.time_created, id: compaction.id };
  const tailId = compaction.tail_start_id;
  if (typeof tailId !== 'string' || tailId.length === 0) return compactionPos;
  if (tailId === compaction.id) return compactionPos;
  const tail = sessionDb.query<PositionRow, [string, string]>(
    'SELECT id, time_created FROM message WHERE session_id = ? AND id = ?',
  ).get(sessionId, tailId);
  if (!tail) return null;
  const tailPos = { timeCreated: Number(tail.time_created), id: tail.id };
  return strictlyAfter(compactionPos, tailPos) ? tailPos : null;
}
