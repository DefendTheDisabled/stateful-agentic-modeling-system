/** Best-effort, instance-local SQLite diagnostics. No bindings or result content enter the log. */
import type { Database } from 'bun:sqlite';
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { samsLogRoot } from './debug.js';

const watched = new WeakSet<object>();
const MAX_LOG_BYTES = 1_048_576;

export interface StatementTiming {
  timestamp: string;
  label: string;
  database: string;
  project?: string;
  method: string;
  durationMs: number;
  rows: number | null;
  changes: number | string | null;
  sql: string;
  failed?: true;
  readOperations?: number;
}

/** Explicit offline profiling/test seams; production callers use the defaults. */
export interface StatementWatchOptions {
  thresholdMs?: number;
  now?: () => number;
  sampleIo?: () => number;
  onStatement?: (record: StatementTiming) => void;
}

function appendTiming(record: StatementTiming): void {
  const root = samsLogRoot();
  const path = join(root, 'sams-slow-statements.log');
  mkdirSync(root, { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  let bytes = 0;
  try { bytes = statSync(path).size; } catch { /* first warning */ }
  if (bytes + Buffer.byteLength(line) > MAX_LOG_BYTES) {
    try { renameSync(path, `${path}.1`); }
    catch {
      // A reader may deny delete-sharing while still allowing writes. Retain a bounded log
      // and this warning, with an explicit gap marker rather than losing every later warning.
      writeFileSync(path, `${JSON.stringify({ timestamp: new Date().toISOString(), event: 'slow_statement_log_truncated',
        reason: 'rotation_failed' })}\n${line}`, 'utf8');
      return;
    }
  }
  appendFileSync(path, line, 'utf8');
}

/**
 * Observe only this connection; preserve returned objects, bindings, errors and iterator cleanup.
 * Bun 1.4.2's query() bypasses prepare(), and Statement's @@iterator bypasses iterate(), so both
 * entry points are wrapped explicitly. Nothing formats SQL or writes a file on the fast path.
 */
export function watchStatements<T extends Database>(db: T, label: string, options: StatementWatchOptions = {}): T {
  try {
    if (watched.has(db)) return db;
    const statements = new WeakSet<object>();
    const threshold = options.thresholdMs ?? 1_000;
    const now = options.now ?? (() => performance.now());
    const write = options.onStatement ?? appendTiming;
    const database = basename(db.filename || ':memory:');
    const project = basename(dirname(db.filename || '')) === '.state' ? basename(dirname(dirname(db.filename))) : undefined;

    function timed(receiver: unknown, original: Function, args: unknown[], sql: string, method: string): any {
      let start: number | undefined, reads: number | undefined;
      try { reads = options.sampleIo?.(); } catch { /* diagnostics only */ }
      try { start = now(); } catch { /* diagnostics only */ }
      let result: any, failed = true;
      try {
        result = original.apply(receiver, args);
        failed = false;
        return result;
      } finally {
        try {
          const elapsed = now() - (start ?? NaN);
          // Optional counters are sampled before logging; log I/O is not charged to SQLite.
          const endReads = options.sampleIo?.();
          if (elapsed > threshold || (threshold === 0 && elapsed === 0)) {
            const rowMethod = ['all', 'values', 'raw'].includes(method);
            write({
              timestamp: new Date().toISOString(), label, database, ...(project ? { project } : {}), method, durationMs: elapsed,
              rows: failed ? null : rowMethod ? result.length : method === 'get' ? (result == null ? 0 : 1)
                : method === 'next' ? (result.done ? 0 : 1) : null,
              changes: !failed && (method === 'run' || method === 'exec') && result?.changes != null ? (typeof result.changes === 'bigint'
                ? String(result.changes) : result.changes) : null,
              sql: sql.replace(/\s+/g, ' ').trim().slice(0, 200),
              ...(failed ? { failed: true as const } : {}),
              ...(reads !== undefined && endReads !== undefined ? { readOperations: endReads - reads } : {}),
            });
          }
        } catch { /* A clock, counter, formatter or log failure must never alter the SQLite outcome. */ }
      }
    }

    function wrapStatement(statement: any, sql: string): any {
      try {
        if (statements.has(statement)) return statement;
        statements.add(statement);
        for (const method of ['run', 'get', 'all', 'values', 'raw']) {
          const original = statement[method];
          if (typeof original !== 'function') continue;
          statement[method] = function (...args: unknown[]) { return timed(this, original, args, sql, method); };
        }
        for (const method of ['iterate', Symbol.iterator]) {
          const original = statement[method];
          if (typeof original !== 'function') continue;
          statement[method] = function (...args: unknown[]) {
            const iterator = original.apply(this, args);
            try {
              const next = iterator.next;
              iterator.next = function (...values: unknown[]) { return timed(this, next, values, sql, 'next'); };
            } catch { /* An unwrappable iterator still works without step diagnostics. */ }
            return iterator;
          };
        }
      } catch { /* Do not turn successful preparation into a diagnostic failure. */ }
      return statement;
    }

    // Pinned Bun 1.4.2 transaction controllers also prepare BEGIN/COMMIT/SAVEPOINT through this
    // native-owned entry point. 1.3.14 has no such symbol and uses the public prepare instead.
    let owned: symbol | undefined;
    for (let prototype = Object.getPrototypeOf(db); prototype && !owned; prototype = Object.getPrototypeOf(prototype)) {
      owned = Object.getOwnPropertySymbols(prototype).find(symbol => symbol.description === 'prepareOwned');
    }
    for (const method of ['prepare', 'query', ...(owned ? [owned] : [])]) {
      const original = (db as any)[method];
      (db as any)[method] = function (...args: unknown[]) {
        return wrapStatement(original.apply(this, args as any), args[0] as string);
      };
    }
    for (const method of ['exec', 'run'] as const) {
      const original = db[method];
      (db as any)[method] = function (...args: unknown[]) { return timed(this, original, args, args[0] as string, method); };
    }
    watched.add(db);
  } catch { /* An unwrappable connection remains usable without diagnostics. */ }
  return db;
}
