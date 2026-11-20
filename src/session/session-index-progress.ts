import type { Database } from 'bun:sqlite';

export const P7_KEY = 'session_v2_index';

export interface IndexProgress {
  version: 1;
  state: 'reconciling' | 'reconciled' | 'unavailable';
  source: string;
  epoch: string;
  retired_chunks: number;
  no_readable_text_match: number;
  absent_session_chunks: number;
  error?: string;
  generation?: string;
  excluded?: Record<string, string>;
}

/** P7's published record only; the native indexer adds any derived exclusions. */
export function readIndexProgress(db: Database): (IndexProgress & { excluded: Record<string, string> }) | null {
  try {
    const p = JSON.parse(
      db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(P7_KEY)?.value ?? 'null',
    );
    if (
      !(
        p?.version === 1
        && ['reconciling', 'reconciled', 'unavailable'].includes(p.state)
        && typeof p.source === 'string'
        && typeof p.epoch === 'string'
      )
    )
      return null;
    p.excluded = { ...p.excluded };
    return p;
  } catch {
    return null;
  }
}
