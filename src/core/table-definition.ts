/**
 * Whole-definition comparison of a stored table (CP-stm-094 audit M-D2 / S-E1).
 *
 * Column pragmas omit CHECK constraints, collations and most table constraints, so a table can
 * match a reference's columns and indexes while declaring something the reference does not. A
 * guard that must refuse "anything else" compares the stored definition itself: SQLite keeps the
 * CREATE TABLE text in `sqlite_master` (with `IF NOT EXISTS` removed, and the name requoted by a
 * rename), so the comparison takes the body from the first `(`, removes comments, folds case and
 * collapses whitespace. The reference is read back from SQLite, never hand-copied.
 *
 * Author: Partner-Opus 2026-10-21 (CP-stm-094 audit repairs).
 */

import { Database } from 'bun:sqlite';

/** The normalized body of a CREATE TABLE statement ('' when there is none). */
export function normalizedTableDefinition(sql: string | null | undefined): string {
  if (!sql) return '';
  const text = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const open = text.indexOf('(');
  if (open < 0) return '';
  return text.slice(open)
    .replace(/;\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim()
    .toLowerCase();
}

/** The stored definition of `table` in `db`, normalized ('' when the table does not exist). */
export function storedTableDefinition(db: Database, table: string): string {
  const statement = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?");
  try {
    return normalizedTableDefinition((statement.get(table) as { sql: string | null } | null)?.sql);
  } finally { statement.finalize(); }
}

const referenceCache = new Map<string, string>();

/** What SQLite stores for `ddl` (one CREATE TABLE of `table`), normalized; computed once. */
export function referenceTableDefinition(ddl: string, table: string): string {
  const cacheKey = `${table}\u0000${ddl}`;
  const cached = referenceCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const reference = new Database(':memory:');
  try {
    reference.exec(ddl);
    const body = storedTableDefinition(reference, table);
    referenceCache.set(cacheKey, body);
    return body;
  } finally { reference.close(); }
}
