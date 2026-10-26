import type { Database } from 'bun:sqlite';
import type { ObservationHost, RootEvidence } from '../../plugin/search-observations.js';

/** One SQLite statement = one read snapshot; fork_session_id deliberately never participates. */
export function ancestry(db: Database, sessionID: string | null, maxHops = 64): { root: string | null; evidence: RootEvidence } {
  const evidence: RootEvidence = { method: 'host_capability', status: 'no_session', chain: [], hops: 0 };
  if (!sessionID) return { root: null, evidence };
  const rows = db.query<{ id: string; parent_id: string | null; depth: number }, [string, number]>(`
    WITH RECURSIVE chain(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM session_v2 WHERE id = ?1
      UNION ALL SELECT s.id, s.parent_id, c.depth + 1 FROM session_v2 s
      JOIN chain c ON s.id = c.parent_id WHERE c.depth < ?2
    ) SELECT id, parent_id, depth FROM chain ORDER BY depth`).all(sessionID, maxHops);
  evidence.chain = rows.map(row => row.id);
  evidence.hops = rows.length ? rows[rows.length - 1].depth : 0;
  if (!rows.length) evidence.status = 'session_missing';
  else if (new Set(evidence.chain).size !== rows.length) evidence.status = 'cycle';
  else {
    const last = rows[rows.length - 1];
    if (last.parent_id === null) { evidence.status = 'root'; return { root: last.id, evidence }; }
    evidence.status = last.depth >= maxHops ? 'depth_exhausted' : 'missing_parent';
  }
  evidence.error = `session ancestry unavailable: ${evidence.status}`;
  return { root: null, evidence };
}

export function observationHost(getDatabase: () => Database): ObservationHost {
  return {
    ancestry(sessionID) {
      try { return ancestry(getDatabase(), sessionID); }
      catch (error) { return { status: 'unknown', reason: `session ancestry unavailable: ${String(error)}` }; }
    },
    // The public plugin context exposes neither Config entries nor ToolOutput's effective
    // state (8408: promise/plugin.ts and core/tool-output.ts). A known default is NOT an
    // observed effective limit: user config and peer transforms can both lower it.
    outputLimits: () => ({ status: 'unknown', reason: 'Host default is 2000 lines / 51200 bytes; effective ToolOutput configuration is unavailable through the public plugin context' }),
  };
}
