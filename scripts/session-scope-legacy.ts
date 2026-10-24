#!/usr/bin/env bun
/**
 * CP-stm-094 E3.2 - the one-time gone-legacy session-index cleanup, bound to the actual
 * contributing session stores.
 *
 * Before CP-stm-094, indexed sessions carried no producer. After its migration, the background
 * classification tags every session it can find in this window's readable store; a session absent
 * from that store stays UNTAGGED (no catalog row, or a withheld row with no source), because
 * absence from one store is not proof the session is gone. This script binds the explicit set of
 * stores that contributed to this project's index (the census), plans the untagged indexed
 * sessions absent from EVERY bound store, and - only with `--apply` - deletes their index rows and
 * records. It never touches a tagged row, never deletes when any bound store is unreadable, and
 * never writes a session store.
 *
 * Usage (out of process; run report-only first, bind the store set, back up, then apply):
 *   bun run scripts/session-scope-legacy.ts --database <abs sams.db> --store <abs opencode.db> [--store ...]
 *   bun run scripts/session-scope-legacy.ts --database <abs sams.db> --store <...> [--store ...] --apply
 * then report-only again. Load `/sams-calibrated-sqlite-migration` before running it.
 *
 * - Report-only (default) runs SELECTs only. Session stores are opened read-only.
 * - `--apply` re-tests every planned session inside its own transaction (still untagged, still
 *   absent from every bound store), deletes at most 64 rows per transaction, and takes each with a
 *   short busy wait (SAMS windows may stay open; a lock that stays busy defers - run again).
 * - Vector deletion needs sqlite-vec on this connection; without it `--apply` refuses.
 * - Refuses a database without the ownership catalog (`session_index_directories`; a window of
 *   this build has not yet migrated it) or without `session_message_embeddings`.
 * - The JSON report lists the bound store addresses, the planned sessions (first 200) and counts.
 *
 * Exit codes: 0 = reported, or applied with nothing planned left; 1 = refused, failed, deferred.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E3.2).
 */

import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { loadExtensions, openExistingDatabase } from '../src/core/database.js';
import { catalogShape, directoryKey } from '../src/session/session-directory.js';
import {
  applyGoneLegacyCleanup,
  planGoneLegacyCleanup,
  type GoneLegacyApplyResult,
  type GoneLegacyStore,
} from '../src/session/session-classification.js';

export const GONE_LEGACY_SESSIONS_LISTED = 200;

export interface GoneLegacyReport {
  database: string | null;
  project_name: string | null;
  mode: 'report' | 'apply';
  outcome: 'reported' | 'complete' | 'incomplete' | 'refused' | 'deferred_busy' | 'failed';
  reason?: string;
  sqlite_vec: boolean;
  /** The bound store set: absolute files and their keyed addresses. */
  stores: Array<{ file: string; source_key: string }>;
  unreadable: Array<{ store: string; error: string }>;
  planned: { sessions: number; rows: number; listed: string[] };
  applied: GoneLegacyApplyResult | null;
  after: { sessions: number; rows: number } | null;
}

const tableExists = (db: Database, name: string): boolean =>
  db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

function projectName(db: Database): string | null {
  if (!tableExists(db, 'project_meta')) return null;
  return db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_name'").get()?.value ?? null;
}

export async function runGoneLegacyCleanup(
  db: Database,
  stores: ReadonlyArray<GoneLegacyStore & { file: string }>,
  options: { apply: boolean; vecLoaded: boolean; database?: string | null; sleep?: (ms: number) => Promise<void> },
): Promise<GoneLegacyReport> {
  const report: GoneLegacyReport = {
    database: options.database ?? null,
    project_name: projectName(db),
    mode: options.apply ? 'apply' : 'report',
    outcome: 'reported',
    sqlite_vec: options.vecLoaded,
    stores: stores.map(s => ({ file: s.file, source_key: s.sourceKey })),
    unreadable: [],
    planned: { sessions: 0, rows: 0, listed: [] },
    applied: null,
    after: null,
  };
  if (stores.length === 0) return { ...report, outcome: 'refused', reason: 'no --store given: the contributing store set must be bound explicitly' };
  if (!tableExists(db, 'session_message_embeddings')) {
    return { ...report, outcome: 'refused', reason: 'session_message_embeddings is missing (a restored database whose index tables a SAMS window has not yet re-created)' };
  }
  const shape = catalogShape(db);
  if (shape !== 'present') {
    return { ...report, outcome: 'refused', reason: `the ownership catalog is ${shape}: open the project once with a CP-stm-094 build first` };
  }
  const plan = planGoneLegacyCleanup(db, stores);
  report.unreadable = plan.unreadable;
  report.planned = { sessions: plan.sessions.length, rows: plan.rows, listed: plan.sessions.slice(0, GONE_LEGACY_SESSIONS_LISTED) };
  if (plan.unreadable.length > 0) {
    return { ...report, outcome: 'refused', reason: 'a bound store could not be read: absence cannot be established' };
  }
  if (!options.apply) return report;
  if (!options.vecLoaded) {
    return { ...report, outcome: 'refused', reason: 'sqlite-vec is not loaded on this connection: vectors of deleted rows would be left behind' };
  }
  try {
    report.applied = await applyGoneLegacyCleanup(db, plan, stores, options.vecLoaded, { sleep: options.sleep });
  } catch (err) {
    return { ...report, outcome: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }
  const after = planGoneLegacyCleanup(db, stores);
  report.after = { sessions: after.sessions.length, rows: after.rows };
  if (report.applied.deferredBusy) return { ...report, outcome: 'deferred_busy', reason: 'the write lock stayed busy; run the script again' };
  // Audit S-E2: a store that became unreadable makes the verification plan empty by refusal, not
  // because nothing remains. Zero remaining is a completion only on a readable re-plan.
  if (after.unreadable.length > 0) {
    report.unreadable = after.unreadable;
    report.after = null;
    return { ...report, outcome: 'incomplete', reason: 'a bound store could not be read after applying: what remains is unknown; run the script again' };
  }
  report.outcome = after.sessions.length === 0 ? 'complete' : 'incomplete';
  if (after.sessions.length > 0) report.reason = `${after.sessions.length} planned sessions remain`;
  return report;
}

// ─── CLI ─────────────────────────────────────────────────────

const USAGE = 'Usage: bun run scripts/session-scope-legacy.ts --database <absolute sams.db> --store <absolute opencode.db> [--store ...] [--apply]';

function parseArgs(argv: string[]): { database: string; stores: string[]; apply: boolean } | string {
  let database: string | null = null;
  const stores: string[] = [];
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--database') database = argv[++i] ?? null;
    else if (arg === '--store') {
      const value = argv[++i];
      if (!value) return USAGE;
      stores.push(value);
    } else return `Unknown argument: ${arg}\n${USAGE}`;
  }
  if (!database || stores.length === 0) return USAGE;
  for (const path of [database, ...stores]) {
    if (!isAbsolute(path)) return `Paths must be absolute: ${path}`;
    if (!existsSync(path) || !statSync(path).isFile()) return `No such database file: ${path}`;
  }
  return { database, stores, apply };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    console.error(args);
    return 1;
  }
  let db: Database | null = null;
  const opened: Database[] = [];
  try {
    db = openExistingDatabase(args.database);
    const { vecLoaded } = loadExtensions(db);
    const stores: Array<GoneLegacyStore & { file: string }> = [];
    for (const file of args.stores) {
      const sourceKey = directoryKey(resolve(file));
      if (!sourceKey) {
        console.error(`Store path has no supported absolute form: ${file}`);
        return 1;
      }
      const store = new Database(file, { readonly: true });
      opened.push(store);
      store.exec('PRAGMA busy_timeout = 2000');
      stores.push({ file, sourceKey, db: store });
    }
    const report = await runGoneLegacyCleanup(db, stores, { apply: args.apply, vecLoaded, database: args.database });
    console.log(JSON.stringify(report, null, 2));
    return report.outcome === 'reported' || report.outcome === 'complete' ? 0 : 1;
  } catch (err) {
    console.error(`session-scope-legacy failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    for (const store of opened) { try { store.close(); } catch { /* closed */ } }
    try { db?.close(); } catch { /* closed */ }
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
