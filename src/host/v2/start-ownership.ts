import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { HistorySource } from './history.js';
import { samsNotice } from './normalize.js';
import { pendingStartKey } from './pending-start.js';

const prefix = 'v2.start_owner:';

/** Project-local provenance, separate from CP060 store presence and pending delivery.
 * Empty/minimal selections have no injection_log entries. Retiring their pending
 * delivery must not erase the evidence that THIS project selected their key. */
export function startOwnership(db: Database, projectPath: string) {
  const project = createHash('sha256').update(projectPath).digest('hex');
  const owns = (sessionID: string, key: string): boolean => {
    if (db.query('SELECT 1 FROM project_meta WHERE key = ?').get(prefix + key)) return true;
    if (db.query('SELECT 1 FROM injection_log WHERE notice_key = ? LIMIT 1').get(key)) return true;
    const pending = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(pendingStartKey(sessionID));
    if (!pending) return false;
    // Invalid pending state proves nothing. Let pendingStartStore's existing
    // validator retire it after this view succeeds; actual DB failures still throw.
    try { return JSON.parse(pending.value)?.key === key; } catch { return false; }
  };
  return {
    minimalKey: (epoch: string) => `minimal:${epoch}:${project}`,
    record(key: string) {
      db.query('INSERT OR IGNORE INTO project_meta (key,value) VALUES (?,?)').run(prefix + key, projectPath);
    },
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
