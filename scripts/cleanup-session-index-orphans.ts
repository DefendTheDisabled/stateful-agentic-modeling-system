#!/usr/bin/env bun
/**
 * CP-stm-086 B5 - one-time cleanup of orphan session-index rows.
 *
 * An orphan is derived index data whose row id has no `session_message_embeddings` row: a
 * `session_content_fts` row, a `vec_session_messages` vector, or a `vector_attribution` row for
 * `vec_session_messages`. Older code left them behind (1,018 keyword rows and 1,211 vectors at
 * the 2026-10-19 census). Search drops them at fusion, but they still take places in
 * `session_search`'s over-fetch, and when they are the nearest neighbours an unscoped search can
 * return nothing. With sqlite-vec loaded, current code keeps metadata, keyword row and vector
 * together (CP-stm-086 D1, D10 and the cleanup transactions). One path still creates orphans:
 * when sqlite-vec is unavailable, replacing changed text leaves the old vector without metadata,
 * because `deleteVecRow` cannot delete it. On AUTOINCREMENT databases that vector does not
 * attach to the new row, so it is a stray row, not a wrong binding (GPT stage-B code audit
 * B-F02). So this script removes the measured historical stock, with no recurring cost; it does
 * not make future orphans impossible. If a later census shows orphans again, run it again.
 *
 * Usage (out of process, once per project at deploy, after the Kopia backup):
 *   bun run scripts/cleanup-session-index-orphans.ts --database <absolute path to sams.db>          report only
 *   bun run scripts/cleanup-session-index-orphans.ts --database <absolute path to sams.db> --apply  delete
 * then report only again. Load `/sams-calibrated-sqlite-migration` before running it.
 *
 * - Report-only (the default) runs SELECTs only: no pragma that writes, no transaction.
 * - `--apply` deletes in write transactions of at most 64 rows, each taken with a 50 ms busy
 *   wait (a busy lock is retried after a pause, so SAMS windows may stay open), and re-tests
 *   every candidate inside its transaction: a row id that has gained a metadata row since
 *   discovery is left alone.
 * - Vector deletion needs sqlite-vec on this connection; without it `--apply` refuses.
 * - It refuses a database without `session_message_embeddings` (a restored database before a
 *   window has re-created its tables): every index row there would look orphaned.
 * - Idempotent: a second run finds nothing. The JSON report on stdout gives counts before and
 *   after.
 *
 * Exit codes: 0 = reported, or applied with nothing left; 1 = refused, failed, or deferred
 * because the write lock stayed busy (run it again).
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B5).
 */

import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { loadExtensions, openExistingDatabase } from '../src/core/database.js';
import { BACKGROUND_BUSY_WAIT_MS, isSqliteBusy, tryBeginImmediate } from '../src/core/short-busy.js';

/** Rows deleted per write transaction, at most (keyword rows, vectors and attribution rows together). */
export const ORPHAN_CLEANUP_MAX_ROWS_PER_TX = 64;

/** Busy retries of one transaction before the run defers (about two minutes of pauses). */
export const ORPHAN_CLEANUP_MAX_BUSY_RETRIES = 60;

export interface OrphanCounts {
  /** `session_content_fts` rows without a metadata row. */
  fts: number;
  /** `vec_session_messages` vectors without a metadata row; 'unknown' when no reader was available. */
  vectors: number | 'unknown';
  /** `vector_attribution` rows of `vec_session_messages` without a metadata row. */
  attribution: number;
}

export interface OrphanCleanupReport {
  database: string | null;
  project_name: string | null;
  mode: 'report' | 'apply';
  /** `incomplete`: orphans remain after an apply that ran to the end (not expected; run again and investigate). */
  outcome: 'reported' | 'complete' | 'incomplete' | 'refused' | 'deferred_busy' | 'failed';
  reason?: string;
  sqlite_vec: boolean;
  /** How vectors were read: sqlite-vec 0.1.9's ordinary `_rowids` shadow table, the vec0 table, or not at all. */
  vector_reader: 'shadow_table' | 'vec0' | 'none';
  before: OrphanCounts | null;
  after: OrphanCounts | null;
  deleted: { fts: number; vectors: number; attribution: number };
  transactions: number;
  max_rows_in_transaction: number;
  longest_transaction_ms: number;
  /** Candidates that had gained a metadata row by the time their transaction re-tested them. */
  skipped_now_valid: number;
  busy_retries: number;
}

export interface OrphanCleanupOptions {
  apply: boolean;
  vecLoaded: boolean;
  database?: string | null;
  /** Test hook: runs before each write transaction is begun, with that transaction's row ids. */
  beforeTransaction?: (ids: readonly number[]) => void;
  sleep?: (ms: number) => Promise<void>;
  maxBusyRetries?: number;
}

interface Candidate { id: number; fts: boolean; vector: boolean; attribution: boolean }

const tableExists = (db: Database, name: string): boolean =>
  db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

const NO_METADATA = 'NOT EXISTS (SELECT 1 FROM session_message_embeddings m WHERE m.id = %ID%)';

function vectorReader(db: Database, vecLoaded: boolean): 'shadow_table' | 'vec0' | 'none' {
  if (tableExists(db, 'vec_session_messages_rowids')) return 'shadow_table';
  if (vecLoaded && tableExists(db, 'vec_session_messages')) return 'vec0';
  return 'none';
}

/** Discovery: every orphan row id, and which kinds of row it has. Read-only. */
function discover(db: Database, reader: 'shadow_table' | 'vec0' | 'none'): { candidates: Candidate[]; vectorsKnown: boolean } {
  const byId = new Map<number, Candidate>();
  const take = (id: number): Candidate => {
    let c = byId.get(id);
    if (!c) { c = { id, fts: false, vector: false, attribution: false }; byId.set(id, c); }
    return c;
  };
  if (tableExists(db, 'session_content_fts')) {
    for (const r of db.query<{ id: number }, []>(
      `SELECT f.rowid AS id FROM session_content_fts f WHERE ${NO_METADATA.replace('%ID%', 'f.rowid')}`,
    ).all()) take(r.id).fts = true;
  }
  if (reader !== 'none') {
    const source = reader === 'shadow_table' ? 'vec_session_messages_rowids' : 'vec_session_messages';
    for (const r of db.query<{ id: number }, []>(
      `SELECT v.rowid AS id FROM ${source} v WHERE ${NO_METADATA.replace('%ID%', 'v.rowid')}`,
    ).all()) take(r.id).vector = true;
  }
  if (tableExists(db, 'vector_attribution')) {
    for (const r of db.query<{ id: number }, []>(
      `SELECT a.vec_rowid AS id FROM vector_attribution a
       WHERE a.vec_table = 'vec_session_messages' AND ${NO_METADATA.replace('%ID%', 'a.vec_rowid')}`,
    ).all()) take(r.id).attribution = true;
  }
  return { candidates: [...byId.values()].sort((a, b) => a.id - b.id), vectorsKnown: reader !== 'none' };
}

function counts(candidates: Candidate[], vectorsKnown: boolean): OrphanCounts {
  return {
    fts: candidates.filter(c => c.fts).length,
    vectors: vectorsKnown ? candidates.filter(c => c.vector).length : 'unknown',
    attribution: candidates.filter(c => c.attribution).length,
  };
}

const rowsOf = (c: Candidate): number => (c.fts ? 1 : 0) + (c.vector ? 1 : 0) + (c.attribution ? 1 : 0);

/** Group candidates so that no transaction deletes more than ORPHAN_CLEANUP_MAX_ROWS_PER_TX rows. */
function groups(candidates: Candidate[]): Candidate[][] {
  const out: Candidate[][] = [];
  let current: Candidate[] = [];
  let rows = 0;
  for (const c of candidates) {
    const n = rowsOf(c);
    if (current.length > 0 && rows + n > ORPHAN_CLEANUP_MAX_ROWS_PER_TX) { out.push(current); current = []; rows = 0; }
    current.push(c);
    rows += n;
  }
  if (current.length > 0) out.push(current);
  return out;
}

function projectName(db: Database): string | null {
  if (!tableExists(db, 'project_meta')) return null;
  return db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_name'").get()?.value ?? null;
}

export async function cleanupSessionIndexOrphans(db: Database, options: OrphanCleanupOptions): Promise<OrphanCleanupReport> {
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const maxBusyRetries = options.maxBusyRetries ?? ORPHAN_CLEANUP_MAX_BUSY_RETRIES;
  const reader = vectorReader(db, options.vecLoaded);
  const report: OrphanCleanupReport = {
    database: options.database ?? null,
    project_name: projectName(db),
    mode: options.apply ? 'apply' : 'report',
    outcome: 'reported',
    sqlite_vec: options.vecLoaded,
    vector_reader: reader,
    before: null,
    after: null,
    deleted: { fts: 0, vectors: 0, attribution: 0 },
    transactions: 0,
    max_rows_in_transaction: 0,
    longest_transaction_ms: 0,
    skipped_now_valid: 0,
    busy_retries: 0,
  };

  if (!tableExists(db, 'session_message_embeddings')) {
    return { ...report, outcome: 'refused', reason: 'session_message_embeddings is missing (a restored database whose index tables a SAMS window has not yet re-created): every index row would look orphaned' };
  }
  const found = discover(db, reader);
  report.before = counts(found.candidates, found.vectorsKnown);
  if (!options.apply) return report;

  if (!options.vecLoaded) {
    return { ...report, outcome: 'refused', reason: 'sqlite-vec is not loaded on this connection: vector orphans cannot be deleted' };
  }

  const hasFts = tableExists(db, 'session_content_fts');
  const hasVec = tableExists(db, 'vec_session_messages');
  const hasAttribution = tableExists(db, 'vector_attribution');
  const stillOrphan = db.prepare<{ ok: number }, [number]>('SELECT 1 AS ok FROM session_message_embeddings WHERE id = ?');
  const deleteFts = hasFts ? db.prepare('DELETE FROM session_content_fts WHERE rowid = ?') : null;
  const deleteVec = hasVec ? db.prepare('DELETE FROM vec_session_messages WHERE rowid = ?') : null;
  const ftsPresent = hasFts ? db.prepare<{ ok: number }, [number]>('SELECT 1 AS ok FROM session_content_fts WHERE rowid = ?') : null;
  // Vector presence from the ordinary `_rowids` shadow table when it exists (a vec0 point read
  // costs about 1.5 MB); otherwise from the vec0 table itself.
  const vecPresentStmt = !hasVec ? null : db.prepare<{ ok: number }, [number]>(reader === 'shadow_table'
    ? 'SELECT 1 AS ok FROM vec_session_messages_rowids WHERE rowid = ?'
    : 'SELECT 1 AS ok FROM vec_session_messages WHERE rowid = ?');
  const vecPresent = (id: number): boolean => vecPresentStmt?.get(id) != null;
  const deleteAttribution = hasAttribution
    ? db.prepare("DELETE FROM vector_attribution WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?") : null;

  try {
    for (const group of groups(found.candidates)) {
      options.beforeTransaction?.(group.map(c => c.id));
      let retries = 0;
      while (!tryBeginImmediate(db, BACKGROUND_BUSY_WAIT_MS)) {
        if (retries >= maxBusyRetries) {
          report.outcome = 'deferred_busy';
          report.reason = `the write lock stayed busy through ${retries} retries; run the script again`;
          report.after = counts(discover(db, reader).candidates, found.vectorsKnown);
          return report;
        }
        retries++;
        report.busy_retries++;
        await sleep(Math.min(2_000, 100 * 2 ** Math.min(retries - 1, 4)));
      }
      const started = performance.now();
      let rows = 0;
      const deleted = { fts: 0, vectors: 0, attribution: 0 };
      try {
        for (const c of group) {
          // The re-test: a row id that has gained a metadata row since discovery is valid now.
          if (stillOrphan.get(c.id)) { report.skipped_now_valid++; continue; }
          // Counted by presence, not by `changes`: a vec0 delete also writes its shadow tables,
          // and SQLite counts those changes too (measured: 2 per vector on sqlite-vec 0.1.9).
          if (deleteFts && ftsPresent!.get(c.id)) { deleteFts.run(c.id); deleted.fts++; rows++; }
          if (deleteVec && vecPresent(c.id)) { deleteVec.run(c.id); deleted.vectors++; rows++; }
          if (deleteAttribution) { const n = deleteAttribution.run(c.id).changes; deleted.attribution += n; rows += n; }
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* not open */ }
        throw err;
      }
      report.deleted.fts += deleted.fts;
      report.deleted.vectors += deleted.vectors;
      report.deleted.attribution += deleted.attribution;
      report.transactions++;
      report.max_rows_in_transaction = Math.max(report.max_rows_in_transaction, rows);
      report.longest_transaction_ms = Math.max(report.longest_transaction_ms, Math.round((performance.now() - started) * 100) / 100);
    }
  } catch (err) {
    report.outcome = isSqliteBusy(err) ? 'deferred_busy' : 'failed';
    report.reason = err instanceof Error ? err.message : String(err);
    try { report.after = counts(discover(db, reader).candidates, found.vectorsKnown); } catch { /* unreadable */ }
    return report;
  }
  report.after = counts(discover(db, reader).candidates, found.vectorsKnown);
  const remaining = report.after.fts + (report.after.vectors === 'unknown' ? 0 : report.after.vectors) + report.after.attribution;
  report.outcome = remaining === 0 ? 'complete' : 'incomplete';
  if (remaining > 0) report.reason = `${remaining} orphan rows remain after the run`;
  return report;
}

// ─── CLI ─────────────────────────────────────────────────────

const USAGE = 'Usage: bun run scripts/cleanup-session-index-orphans.ts --database <absolute path to sams.db> [--apply]';

function parseArgs(argv: string[]): { database: string; apply: boolean } | string {
  let database: string | null = null;
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--database') database = argv[++i] ?? null;
    else return `Unknown argument: ${arg}\n${USAGE}`;
  }
  if (!database) return USAGE;
  if (!isAbsolute(database)) return `--database must be an absolute path: ${database}`;
  if (!existsSync(database) || !statSync(database).isFile()) return `No such database file: ${database}`;
  return { database, apply };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    console.error(args);
    return 1;
  }
  // No connection pragma: report-only must write nothing, and --apply needs only the short
  // busy waits it sets around each BEGIN IMMEDIATE.
  let db: Database | null = null;
  try {
    db = openExistingDatabase(args.database);
    const { vecLoaded } = loadExtensions(db);
    const report = await cleanupSessionIndexOrphans(db, { apply: args.apply, vecLoaded, database: args.database });
    console.log(JSON.stringify(report, null, 2));
    return report.outcome === 'reported' || report.outcome === 'complete' ? 0 : 1;
  } catch (err) {
    console.error(`cleanup-session-index-orphans failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
