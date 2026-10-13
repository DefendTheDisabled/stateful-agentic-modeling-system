/**
 * CP-stm-078 §4.3, §4.5, §4.6 - which deliveries a session holds.
 *
 * One rule (§4.5): a row with a notice key or a carrier message is held while that notice or
 * message is among the saved messages OpenCode gives the model; `carrier_saved` records whether
 * it still exists anywhere in saved history. Rows with neither keep today's meaning and are never
 * touched here. The saved conversation is read through `session/stored-history.ts`; ICM's request
 * view is never used.
 */

import type { Database } from 'bun:sqlite';
import { readHistoryView, type HistoryView } from '../session/stored-history.js';

/** SAMS's own request-only delivery types (§4.2 bookkeeping). */
const REQUEST_ONLY_TYPES_SQL = `'initial', 'reintroduction', 'refresh', 'activation', 'critical_monitor'`;

/** Notice keys and carrier message IDs SAMS has recorded for a session. */
export function readRecordedCarriers(db: Database, sessionId: string): { noticeKeys: string[]; carrierIds: string[] } {
  const noticeKeys = db.query<{ notice_key: string }, [string]>(
    'SELECT DISTINCT notice_key FROM injection_log WHERE session_id = ? AND notice_key IS NOT NULL',
  ).all(sessionId).map(row => row.notice_key);
  const carrierIds = db.query<{ carrier_message_id: string }, [string]>(
    `SELECT DISTINCT carrier_message_id FROM injection_log
     WHERE session_id = ? AND notice_key IS NULL AND carrier_message_id IS NOT NULL`,
  ).all(sessionId).map(row => row.carrier_message_id);
  return { noticeKeys, carrierIds };
}

/** Read the session's saved history, including every carrier SAMS has recorded for it. */
export function readSessionView(db: Database, sessionDb: Database, sessionId: string): HistoryView {
  const { carrierIds } = readRecordedCarriers(db, sessionId);
  return readHistoryView(sessionDb, sessionId, carrierIds);
}

/**
 * Apply the held rule in both directions to every keyed and carrier row of the session.
 * Returns the number of rows changed.
 */
export function applyReconciliation(db: Database, sessionId: string, view: HistoryView): number {
  const { noticeKeys, carrierIds } = readRecordedCarriers(db, sessionId);
  const byKey = db.prepare<unknown, [number, number, string, string, number, number]>(`
    UPDATE injection_log SET still_in_context = ?, carrier_saved = ?
    WHERE session_id = ? AND notice_key = ?
      AND (still_in_context IS NOT ? OR carrier_saved IS NOT ?)
  `);
  const byCarrier = db.prepare<unknown, [number, number, string, string, number, number]>(`
    UPDATE injection_log SET still_in_context = ?, carrier_saved = ?
    WHERE session_id = ? AND notice_key IS NULL AND carrier_message_id = ?
      AND (still_in_context IS NOT ? OR carrier_saved IS NOT ?)
  `);
  let changed = 0;
  db.transaction(() => {
    for (const key of noticeKeys) {
      const state = view.noticeKeys.get(key);
      const held = state?.inView ? 1 : 0;
      const saved = state ? 1 : 0;
      changed += byKey.run(held, saved, sessionId, key, held, saved).changes;
    }
    for (const carrier of carrierIds) {
      const state = view.carriers.get(carrier);
      const held = state?.inView ? 1 : 0;
      const saved = state ? 1 : 0;
      changed += byCarrier.run(held, saved, sessionId, carrier, held, saved).changes;
    }
  })();
  return changed;
}

/**
 * Before a start is selected (§4.2): clear SAMS's request-only deliveries. After a completed
 * native compaction (§4.7), clear every row with neither a notice key nor a carrier, as today's
 * compaction reset does. Rows are never deleted.
 */
export function clearUnkeyedDeliveries(db: Database, sessionId: string, afterCompaction: boolean): number {
  const typeFilter = afterCompaction ? '' : `AND injection_type IN (${REQUEST_ONLY_TYPES_SQL})`;
  return db.prepare<unknown, [string]>(`
    UPDATE injection_log SET still_in_context = 0
    WHERE session_id = ?
      AND notice_key IS NULL AND carrier_message_id IS NULL
      AND still_in_context IS NOT 0
      ${typeFilter}
  `).run(sessionId).changes;
}

/** A notice was stored (`"stored"` or `"existing"`): its rows are held and saved. */
export function confirmNoticeRows(db: Database, sessionId: string, noticeKey: string): number {
  return db.prepare<unknown, [string, string]>(`
    UPDATE injection_log SET still_in_context = 1, carrier_saved = 1
    WHERE session_id = ? AND notice_key = ?
  `).run(sessionId, noticeKey).changes;
}

interface CopyRow {
  id: number;
  state_entry_id: number;
  content_hash: string;
  injected_at: string;
  injection_type: string;
  message_position: number | null;
  still_in_context: number | null;
  notice_key: string | null;
  carrier_message_id: string | null;
  observed_revision: string | null;
  carrier_saved: number | null;
}

/**
 * Fork (§4.6): copy to the target the source rows whose notice key is among the target's stored
 * SAMS notices, and the rows whose carrier message was copied (rewritten to the mapped ID), in
 * source row-ID order with their timestamps and revisions. No accessibility effect. A target that
 * already has keyed or carrier rows is left alone. Returns the number of rows copied.
 */
export function copyForkRows(
  db: Database,
  sourceSessionId: string,
  targetSessionId: string,
  targetNoticeKeys: ReadonlySet<string>,
  messageIDMap: Readonly<Record<string, string>>,
): number {
  const existing = db.query<{ n: number }, [string]>(
    `SELECT COUNT(*) AS n FROM injection_log
     WHERE session_id = ? AND (notice_key IS NOT NULL OR carrier_message_id IS NOT NULL)`,
  ).get(targetSessionId);
  if ((existing?.n ?? 0) > 0) return 0;

  const rows = db.query<CopyRow, [string]>(`
    SELECT id, state_entry_id, content_hash, injected_at, injection_type, message_position,
           still_in_context, notice_key, carrier_message_id, observed_revision, carrier_saved
    FROM injection_log
    WHERE session_id = ? AND (notice_key IS NOT NULL OR carrier_message_id IS NOT NULL)
    ORDER BY id ASC
  `).all(sourceSessionId);

  const insert = db.prepare(`
    INSERT INTO injection_log (
      session_id, state_entry_id, content_hash, injected_at, injection_type, message_position,
      still_in_context, notice_key, carrier_message_id, observed_revision, carrier_saved
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let copied = 0;
  db.transaction(() => {
    for (const row of rows) {
      let carrier: string | null = null;
      if (row.notice_key !== null) {
        if (!targetNoticeKeys.has(row.notice_key)) continue;
      } else {
        const mapped = row.carrier_message_id !== null && Object.hasOwn(messageIDMap, row.carrier_message_id)
          ? messageIDMap[row.carrier_message_id]
          : undefined;
        if (typeof mapped !== 'string' || mapped.length === 0) continue;
        carrier = mapped;
      }
      insert.run(
        targetSessionId, row.state_entry_id, row.content_hash, row.injected_at, row.injection_type,
        row.message_position, row.still_in_context, row.notice_key, carrier, row.observed_revision,
        row.carrier_saved,
      );
      copied += 1;
    }
  })();
  return copied;
}
