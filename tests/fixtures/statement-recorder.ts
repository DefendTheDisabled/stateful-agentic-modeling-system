/**
 * Records the statements bun:sqlite's prepare() and query() make, once each, alike on every Bun this suite runs on.
 *
 * Bun 1.3.14's query() builds its statement through prepare(); Bun 1.4.x's does not (measured on 1.4.2 and 1.4.4,
 * 2026-11-20), so a spy on prepare() alone sees no query() statement there. This records each statement at the
 * outermost of the two calls, so a 1.3.14 query() is not counted twice.
 *
 * It patches Database.prototype. A connection that core/slow-statement.ts watchStatements wraps (openDatabase, the
 * FinalizingDatabase family) binds its own prepare and query when it opens, so open such a connection after the
 * recorder is installed; for a connection that is already open, wrap that connection's own methods instead.
 * Such a connection keeps calling the recorder's functions after restore(), so they then forward without recording
 * rather than break it.
 */
import { Database, type Statement } from 'bun:sqlite';

export interface StatementRecorder {
  /** The recorded statements, in the order they were made. */
  statements: Statement[];
  /** Puts prepare() and query() back; any connection that bound the recorder's versions keeps working, unrecorded. */
  restore(): void;
}

/** Records each statement whose connection and SQL text `keep` accepts (every statement by default). */
export function recordStatements(keep: (db: Database, sql: string) => boolean = () => true): StatementRecorder {
  const statements: Statement[] = [];
  let depth = 0;
  let recording = true;
  const prototype = Database.prototype as unknown as Record<'prepare' | 'query', (...args: unknown[]) => unknown>;
  const saved = (['prepare', 'query'] as const).map(name => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (!descriptor || typeof descriptor.value !== 'function') throw new Error(`Database.prototype.${name} is not an own method`);
    return [name, descriptor] as const;
  });
  for (const [name, descriptor] of saved) {
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(prototype, name, { ...descriptor, value: function (this: Database, ...args: unknown[]) {
      if (!recording) return original.apply(this, args);
      depth++;
      let statement: unknown;
      try { statement = original.apply(this, args); } finally { depth--; }
      if (depth === 0 && keep(this, String(args[0]))) statements.push(statement as Statement);
      return statement;
    } });
  }
  return { statements, restore: () => {
    recording = false;
    for (const [name, descriptor] of saved) Object.defineProperty(prototype, name, descriptor);
  } };
}
