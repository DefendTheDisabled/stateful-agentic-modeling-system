/** File-local statements own their lifetime, including temporary foreign connections (CP106). */
import type { Database } from 'bun:sqlite';
import { withShortBusyWait } from '../core/short-busy.js';

export type FileBinding = string | number | bigint | null;

/** Background CAS writers take the write lock BEFORE reading their preimage. */
export function fileWrite<T>(db: Database, write: () => T): T {
  return withShortBusyWait(db, () => db.transaction(write).immediate());
}

export function fileRows<T>(db: Database, sql: string, ...bindings: FileBinding[]): T[] {
  const statement = db.prepare(sql);
  try { return statement.all(...bindings) as T[]; }
  finally { statement.finalize(); }
}

export function fileRow<T>(db: Database, sql: string, ...bindings: FileBinding[]): T | null {
  const statement = db.prepare(sql);
  try { return (statement.get(...bindings) as T | null) ?? null; }
  finally { statement.finalize(); }
}

export function fileRun(db: Database, sql: string, ...bindings: FileBinding[]) {
  const statement = db.prepare(sql);
  try { return statement.run(...bindings); }
  finally { statement.finalize(); }
}
