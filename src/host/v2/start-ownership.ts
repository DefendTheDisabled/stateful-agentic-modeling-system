import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { HistorySource } from './history.js';
import { samsNotice } from './normalize.js';
import { pendingStartKey } from './pending-start.js';

const prefix = 'v2.start_owner:';

/** Seek distinct session prefixes, then seek the notice within each prefix. No
 * persistent index/backfill and no negative cache that could miss an UPDATE or
 * deletion. The uncommon cross-session path grows with sessions, not log rows. */
export const CROSS_SESSION_START = `WITH RECURSIVE owners(session_id) AS (
  SELECT MIN(session_id) FROM injection_log WHERE notice_key IS NOT NULL
  UNION ALL
  SELECT (SELECT MIN(i.session_id) FROM injection_log i
    WHERE i.notice_key IS NOT NULL AND i.session_id > owners.session_id)
  FROM owners WHERE session_id IS NOT NULL
)
SELECT 1 FROM owners WHERE session_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM injection_log i WHERE i.session_id = owners.session_id AND i.notice_key = ?
) LIMIT 1`;

/** Project-local provenance, separate from CP060 store presence and pending delivery.
 * Empty/minimal selections have no injection_log entries. Retiring their pending
 * delivery must not erase the evidence that THIS project selected their key. */
export function startOwnership(db: Database, projectPath: string) {
  const project = createHash('sha256').update(projectPath).digest('hex');
  const owns = (sessionID: string, key: string): boolean => {
    if (db.query('SELECT 1 FROM project_meta WHERE key = ?').get(prefix + key)) return true;
    if (db.query('SELECT 1 FROM injection_log WHERE session_id = ? AND notice_key = ? LIMIT 1').get(sessionID, key)) return true;
    const pending = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(pendingStartKey(sessionID));
    // Invalid pending state proves nothing. Let pendingStartStore's existing
    // validator retire it after this view succeeds; actual DB failures still throw.
    try { if (pending && JSON.parse(pending.value)?.key === key) return true; } catch { /* invalid pending proves nothing */ }
    return !!db.query(CROSS_SESSION_START).get(key);
  };
  return {
    owns,
    generation() {
      // total_changes covers this connection; data_version covers other connections;
      // schema_version also invalidates a same-connection DDL/restore boundary.
      // Include the caller's transaction boundary: total_changes does NOT rewind
      // on rollback, so a projection made inside a writer must not outlive it.
      return `${db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n}:${db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version}:${db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version}:${db.inTransaction ? randomUUID() : 0}`;
    },
    snapshot<T>(read: () => T): T { return db.transaction(read)(); },
    minimalKey: (epoch: string) => `minimal:${epoch}:${project}`,
    record(key: string) {
      db.query('INSERT OR IGNORE INTO project_meta (key,value) VALUES (?,?)').run(prefix + key, projectPath);
    },
    /** Full-refresh comparison helper; production uses owns/generation at query time. */
    source(source: HistorySource): HistorySource {
      return { status: source.status, async read(sessionID) {
        const rows = await source.read(sessionID);
        return rows.map(row => {
          const marker = samsNotice(row);
          if (!marker || marker.kind !== 'context' || owns(sessionID, marker.key)) return row;
          // Only this activation's materialized recognition changes; stored bytes and the
          // actual request remain untouched. A foreign start is not local selection proof.
          return { ...row, metadata: { ...row.metadata, stored_notice: { ...marker, producer: 'sams-foreign-project' } } };
        });
      } };
    },
  };
}
