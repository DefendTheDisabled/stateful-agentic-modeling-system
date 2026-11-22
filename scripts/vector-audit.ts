/** CP-stm-106 shipped maintenance entry. Explicit database, check by default, derived repair only. */
import { Database } from 'bun:sqlite';
import { basename, resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { loadExtensions } from '../src/core/database.js';
import { auditProjectVectorCurrency } from '../src/lifecycle/maintenance.js';
import { rearmLegacyVectorChecks } from '../src/lifecycle/vector-currency.js';
import { physicalVectorRowidsSql, vectorFamily } from '../src/embedding/vector-family.js';

const usage = 'bun --no-env-file scripts/vector-audit.ts --db <existing sams.db> [--check | --repair] [--table <compiled-family>]';

export function parseVectorAuditArgs(args: readonly string[]) {
  let database: string | undefined, mode: 'check' | 'repair' | undefined;
  const tables: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === '--check' || argument === '--repair') {
      if (mode !== undefined) throw new Error('Choose exactly one --check or --repair flag');
      mode = argument === '--repair' ? 'repair' : 'check';
    } else if (argument === '--db' || argument === '--table') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
      if (argument === '--db') {
        if (database !== undefined) throw new Error('Supply --db once');
        database = resolve(value);
      } else tables.push(value);
    } else throw new Error(`Unknown argument ${argument}`);
  }
  if (!database) throw new Error('--db is required; no project or database is selected implicitly');
  if (basename(database).toLowerCase().startsWith('.env') || basename(database).toLowerCase() === 'opencode.db') {
    throw new Error('Only an explicit SAMS database may be inspected');
  }
  return { database, repair: mode === 'repair', ...(tables.length ? { tables } : {}) };
}

export async function runVectorAuditCli(args = process.argv.slice(2)): Promise<number> {
  let parsed: ReturnType<typeof parseVectorAuditArgs>;
  try { parsed = parseVectorAuditArgs(args); }
  catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Invalid arguments', usage }));
    return 2;
  }
  let existingFile = false;
  try { existingFile = existsSync(parsed.database) && statSync(parsed.database).isFile(); } catch { /* unavailable is not an existing file */ }
  if (!existingFile) {
    console.error(JSON.stringify({ error: 'The named database must already exist; nothing was created', usage }));
    return 2;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  let db: Database | undefined;
  const closeOnExit = () => db?.close(true);
  try {
    db = new Database(parsed.database, parsed.repair ? { create: false, readwrite: true } : { readonly: true });
    // Explicit exit does not unwind finally; Bun can checkpoint an open reader at shutdown.
    process.on('exit', closeOnExit);
    db.exec('PRAGMA busy_timeout=2000');
    if (!parsed.repair) db.exec('PRAGMA query_only=ON');
    // Extension absence is not permission to manufacture vector results. The audit still
    // fences stale provenance; unreadable physical storage is reported by its normal path.
    const extension = loadExtensions(db);
    const result = await auditProjectVectorCurrency(db, { repair: parsed.repair, tables: parsed.tables, signal: abort.signal });
    const rearmed = parsed.repair && !result.interrupted && !abort.signal.aborted
      ? rearmLegacyVectorChecks(db, parsed.tables) : 0;
    const auditDb = db;
    const derived_cleanup_candidates = Object.fromEntries(Object.keys(result.tables).map(table => {
      const family = vectorFamily(table)!;
      let orphan_vectors: number | null = null;
      try {
        orphan_vectors = auditDb.query<{ n: number }, []>(`SELECT count(*) AS n FROM (${physicalVectorRowidsSql(table)})
          WHERE rowid NOT IN (SELECT rowid FROM (${family.sourceRowidsSql}))`).get()!.n;
      } catch { /* Unreadable storage is unknown, not zero or permission to delete. */ }
      return [table, { orphan_vectors }];
    }));
    console.log(JSON.stringify({ ...result, derived_cleanup_candidates, vector_extension_loaded: extension.vecLoaded, legacy_checks_rearmed: rearmed,
      ...(rearmed ? { legacy_check_retry: 'Re-armed for the next normal one-time-job pass; no embeddings dispatched by this CLI.' } : {}),
      production_execution: 'Requires separate authorization; this command does not grant it.' }, null, 2));
    return result.interrupted ? 130 : 0;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Vector audit failed',
      boundary: 'No migrations or primary-content/history/FTS repair is attempted.' }));
    return 1;
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    closeOnExit();
    process.off('exit', closeOnExit);
  }
}

if (import.meta.main) process.exitCode = await runVectorAuditCli();
