import type { Database } from 'bun:sqlite';

/** Read this project's clock without creating or advancing it (CP-stm-084 H1/H3). */
export function readSessionCounter(db: Database): number | null {
  const value = db.query<{ value: string }, []>(
    "SELECT value FROM project_meta WHERE key = 'session_counter'",
  ).get()?.value;
  if (value === undefined || value === null || value.trim() === '') return null;
  const counter = Number(value);
  return Number.isInteger(counter) && counter >= 0 ? counter : null;
}
