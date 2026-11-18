import type { Database } from 'bun:sqlite';

/** CP107 P3e: an inbox receipt is not an S9 row; retain its selection across activations. */
export interface PendingStart {
  sessionID: string;
  key: string;
  text: string;
  selectionMs: number;
  epochId: string;
}

export const pendingStartKey = (sessionID: string) => `v2.pending_start:${sessionID}`;

/** Runtime state in the existing project_meta TEXT store. All failures retain the old, volatile fallback. */
export function pendingStartStore(db: Database, report: (kind: string, error: unknown) => void) {
  const attempt = <T>(kind: string, work: () => T): T | undefined => {
    try { return work(); }
    catch (error) { report(`pending-start:${kind}`, error); return undefined; }
  };
  const remove = (sessionID: string) => attempt('remove', () => {
    db.query('DELETE FROM project_meta WHERE key = ?').run(pendingStartKey(sessionID));
  });
  return {
    remove,
    has(sessionID: string): boolean {
      return attempt('read', () => db.query('SELECT 1 FROM project_meta WHERE key = ?').get(pendingStartKey(sessionID)) !== null) ?? false;
    },
    save(value: PendingStart): void {
      attempt('save', () => db.query(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`)
        .run(pendingStartKey(value.sessionID), JSON.stringify(value)));
    },
    read(sessionID: string): PendingStart | undefined {
      return attempt('read', () => {
        const row = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(pendingStartKey(sessionID));
        if (!row) return undefined;
        let value: PendingStart;
        try {
          value = JSON.parse(row.value) as PendingStart;
          if (!value || value.sessionID !== sessionID || typeof value.key !== 'string' || !value.key
            || typeof value.text !== 'string' || !Number.isFinite(value.selectionMs) || typeof value.epochId !== 'string') throw new Error();
        } catch {
          // JSON.parse can quote input in its error. Diagnose the shape, never saved text.
          report('pending-start:invalid', 'Invalid pending start record');
          remove(sessionID); // invalid runtime state must not produce the same report on every hook
          return undefined;
        }
        return value;
      });
    },
  };
}
