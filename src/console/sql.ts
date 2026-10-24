/**
 * CP-stm-104: statements the console and the offer builder prepare, run once and finalize, instead of `db.query`'s
 * cache. The console reads other projects' databases on short-lived connections, and Bun 1.3.14's close() finalizes
 * only 20 cached query texts; the builder's IN lists vary in length, so cached texts would also accumulate.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';

export function once(db: Database) {
  return {
    query<R, P extends SQLQueryBindings[] = SQLQueryBindings[]>(sql: string) {
      return {
        all: (...params: P): R[] => {
          const statement = db.prepare<R, SQLQueryBindings[]>(sql);
          try { return statement.all(...params); } finally { statement.finalize(); }
        },
        get: (...params: P): R | null => {
          const statement = db.prepare<R, SQLQueryBindings[]>(sql);
          try { return statement.get(...params) ?? null; } finally { statement.finalize(); }
        },
      };
    },
  };
}
