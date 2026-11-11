/** CP-stm-107 / CP-104: bounded host-store reads through P4's read-only, schema-probed connection.
 * Core dcafd401ec: session/sql.ts:28-131; schema/session-message.ts:78-101,187-249.
 * This is a console-wide bulk operation, not the public per-session S9 tool reader. */
import type { Database } from 'bun:sqlite';
import { readFunnelText, type FunnelHostReader } from '../../console/funnel.js';
import { once } from '../../console/sql.js';
import { openSessionDatabase, probeSessionDatabase } from './session-db.js';

/** Only the funnel adds this dependency; older stores do not disable P4's other bulk operations. */
export const FUNNEL_COLUMNS = { session_part: ['message_id', 'ordinal', 'type', 'data'] } as const;

export interface ConsoleSessionRow { id: string; parent_id: string | null; agent: string | null; time_created: number }

/** Stored native metadata, not a reconstruction of SAMS's primary-agent or started-at records. */
export function consoleSessionRows(db: Database, ids: readonly string[]): ConsoleSessionRow[] {
  return once(db).query<ConsoleSessionRow, [string]>(`SELECT id, parent_id, agent, time_created FROM session_v2
    WHERE id IN (SELECT value FROM json_each(?)) ORDER BY time_created, id`).all(JSON.stringify(ids));
}

export interface ConsoleSessionReader extends FunnelHostReader {
  sessions(ids: readonly string[]): ConsoleSessionRow[];
  close(): void;
}

/** Offline entry point: explicit v2 DB path, same read-only/probed source and bounded text as the live console.
 * Call close() in finally. Text reads return null (no qualifying message), a bounded text result, or an explicit
 * unknown reason; no message/tool payload beyond those selected text spans is returned. */
export function openConsoleSessionReader(dbPath: string): ConsoleSessionReader {
  const db = openSessionDatabase(dbPath);
  try {
    return { ...funnelReader(db), sessions: ids => consoleSessionRows(db, ids), close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}

export function funnelReader(db: Database): FunnelHostReader {
  probeSessionDatabase(db, FUNNEL_COLUMNS);
  return {
    parents: ids => consoleSessionRows(db, ids),
    messageText(session, order, untilMs) {
      const fromEnd = order === 'last-assistant';
      // Match v1's creation-time/ID order. Handover copies are a presented/context-managed replay, not another
      // original stored message (Core acf/context/handover.ts:47-53; stats.ts/revert.ts exclude exactly text copyOf).
      const message = once(db).query<{ id: string; type: string; status: string | null; time_created: number; imported: number; shape: string | null; replay: number }, [string, number]>(`
        SELECT id, type, time_created, COALESCE(json_type(data, '$.metadata.acf.importedV1') = 'true', 0) AS imported,
          json_type(data, '$.content') AS shape, json_extract(data, '$.status') AS status,
          (coalesce(json_extract(data, '$.native.messages'), json_extract(data, '$.providerContext')) IS NOT NULL) AS replay
        FROM session_message WHERE session_id = ? AND time_created <= ?
          AND json_type(data, '$.metadata.acf.copyOf') IS NOT 'text' AND ${fromEnd
          ? "type IN ('assistant', 'compaction')"
          : "type = 'user' AND json_type(data, '$.text') = 'text' AND (json_extract(data, '$.text') != '' OR json_type(data, '$.metadata.acf.importedV1') = 'true')"}
        ORDER BY time_created ${fromEnd ? 'DESC' : 'ASC'}, id ${fromEnd ? 'DESC' : 'ASC'} LIMIT 1`).get(session, untilMs);
      if (!message) return null;
      // Core v1-migration.bun.ts:496-509,604-607,736-739: imported user text may include file-reference text and
      // omits ignored parts; assistant text loses part-level synthetic flags. Neither is the original v1 text view.
      if (message.imported) return { unknown: 'selected imported-v1 message has no recoverable v1 part-level text provenance' };
      if (message.type === 'compaction' && message.status !== 'completed')
        return { unknown: 'selected unfinished compaction has no equivalent v1 final assistant message' };
      // v1 stored a completed compaction summary as an assistant message. Native provider replay instead stores a
      // provider-owned window: there is no equivalent plain final assistant text to substitute for that window.
      if (message.type === 'compaction' && message.replay) return { unknown: 'selected provider compaction has no equivalent v1 final assistant text' };
      const assistant = message.type === 'assistant', path = message.type === 'compaction' ? '$.summary' : '$.text';
      if (assistant && message.shape !== 'array') throw new Error('native assistant content is not an array');
      // Core history.withParts prefers existing part rows even when inline content is nonempty. A tool-only part
      // set is authoritative too: never fall back to stale inline text merely because the set has no text parts.
      const separate = assistant && !!once(db).query<{ n: number }, [string]>(
        'SELECT EXISTS(SELECT 1 FROM session_part WHERE message_id = ?) AS n').get(message.id)?.n;
      const text = separate ? "json_extract(p.data, '$.text')" : assistant ? "json_extract(p.value, '$.text')" : `json_extract(m.data, '${path}')`;
      const parts = separate ? 'JOIN session_part p ON p.message_id = m.id' : assistant ? ", json_each(m.data, '$.content') p" : '';
      const filter = separate ? "AND p.type = 'text'" : assistant ? "AND json_extract(p.value, '$.type') = 'text'" : '';
      const lengths = once(db).query<{ ordinal: number; n: number }, [string]>(`
        SELECT ${separate ? 'p.ordinal' : assistant ? 'CAST(p.key AS INTEGER)' : '0'} AS ordinal, length(CAST(${text} AS BLOB)) AS n
        FROM session_message m ${parts} WHERE m.id = ? ${filter}
        ${assistant ? 'ORDER BY ordinal DESC' : ''}`).all(message.id);
      const span = db.prepare<{ b: Uint8Array | null }, [number, number, number, string]>(`
        SELECT substr(CAST(json_extract(data, ${separate ? "'$.text'" : assistant ? "'$.content[' || ?1 || '].text'" : `'${path}'`}) AS BLOB), ?2, ?3) AS b
        FROM ${separate ? 'session_part WHERE message_id = ?4 AND ordinal = ?1' : 'session_message WHERE id = ?4'}`);
      try {
        return { ...readFunnelText(lengths, (part, start, take) => span.get(part.ordinal, start, take, message.id)?.b, fromEnd), at: message.time_created };
      } finally { span.finalize(); }
    },
  };
}
