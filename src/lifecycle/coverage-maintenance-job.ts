/**
 * CP-stm-087 BD5: explicit, external word-match-index maintenance actions. CLI-only (scripts/apply-migrations.ts):
 * never imported by the plugin, a tool, startup, maintenance or any timer, so no full build can run on an OpenCode
 * server thread (director ruling 3).
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:40-05:00
 *
 * The caller has already established identity, a coherent stamp prefix and NO pending migration on this same
 * connection, and has applied no connection pragma. Every write action takes the lock with ONE short attempt per
 * transaction (short-busy.ts) and re-checks compatibility inside it; nothing retries silently.
 */
import type { Database } from 'bun:sqlite';
import { tryBeginImmediate, BACKGROUND_BUSY_WAIT_MS } from '../core/short-busy.js';
import {
  coverageStoreCondition, installSearchCoverage, uninstallSearchCoverage, setSearchCoverageIntent,
} from '../core/search-coverage-schema.js';
import { drainCoverageBatch, verifyCoverage } from '../write/search-coverage-maintenance.js';
import { SEARCH_COVERAGE_BATCH_ROWS } from '../constants.js';

export type CoverageAction = 'build' | 'verify' | 'reinstall' | 'disable' | 'reactivate' | 'uninstall';
export type CoverageOutcome = 'COMPLETE' | 'PARTIAL' | 'DEFERRED' | 'REFUSED' | 'CONFLICT' | 'READY' | 'NOT_READY' | 'MISMATCH' | 'APPLIED';
export interface CoverageJobResult { outcome: CoverageOutcome; exitCode: 0 | 1; report: Record<string, unknown> }

const done = (outcome: CoverageOutcome, report: Record<string, unknown>): CoverageJobResult =>
  ({ outcome, exitCode: outcome === 'COMPLETE' || outcome === 'READY' || outcome === 'APPLIED' ? 0 : 1, report });

/** Writer-connection settings that change nothing persistent (no journal_mode, optimize, migration or extension). */
function writerSession(db: Database): void {
  db.exec('PRAGMA busy_timeout = 0');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = OFF');
  db.exec('PRAGMA trusted_schema = OFF');
}

function inWrite<T>(db: Database, waitMs: number, body: () => T): { busy: true } | { busy: false; value: T } {
  if (!tryBeginImmediate(db, waitMs)) return { busy: true };
  try {
    const value = body();
    db.exec('COMMIT');
    return { busy: false, value };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* the original error is reported */ }
    throw error;
  }
}

export function runCoverageAction(db: Database, action: CoverageAction, options: { maxRows: number; waitMs?: number; batchRows?: number }): CoverageJobResult {
  const waitMs = options.waitMs ?? BACKGROUND_BUSY_WAIT_MS;
  if (action === 'verify') return verify(db);
  writerSession(db);
  switch (action) {
    case 'build': return build(db, options.maxRows, options.batchRows ?? SEARCH_COVERAGE_BATCH_ROWS, waitMs);
    case 'reinstall': {
      const r = inWrite(db, waitMs, () => installSearchCoverage(db));
      return r.busy ? done('DEFERRED', { reason: 'busy', committed: 0 }) : done('APPLIED', { action, rows_marked_pending: r.value });
    }
    case 'disable':
    case 'reactivate': {
      const r = inWrite(db, waitMs, () => setSearchCoverageIntent(db, action === 'disable' ? 'disabled' : 'enabled'));
      if (r.busy) return done('DEFERRED', { reason: 'busy', committed: 0 });
      return r.value ? done('APPLIED', { action, condition: coverageStoreCondition(db, true) })
        : done('CONFLICT', { action, reason: 'no word-match index state row; reinstall first' });
    }
    case 'uninstall': {
      const r = inWrite(db, waitMs, () => uninstallSearchCoverage(db));
      return r.busy ? done('DEFERRED', { reason: 'busy', committed: 0 }) : done('APPLIED', { action, kept: 'search_cov_state (intent)' });
    }
  }
}

function build(db: Database, maxRows: number, batchRows: number, waitMs: number): CoverageJobResult {
  let processed = 0, batches = 0, remaining: number | null = null;
  for (;;) {
    const allowance = maxRows - processed;
    if (allowance <= 0) return done('PARTIAL', { processed, batches, remaining, reason: 'row limit reached' });
    let refusal: CoverageJobResult | null = null;
    const r = inWrite(db, waitMs, () => {
      const condition = coverageStoreCondition(db);
      if (condition.state !== 'usable') {
        refusal = condition.state === 'disabled' ? done('REFUSED', { processed, batches, reason: 'word-match index is disabled' })
          : done('CONFLICT', { processed, batches, reason: `${condition.state}${'reason' in condition ? `: ${condition.reason}` : ''}; reinstall required` });
        return null;
      }
      return drainCoverageBatch(db, Math.min(batchRows, allowance));
    });
    if (r.busy) return done('DEFERRED', { reason: 'busy', processed, batches, remaining });
    if (refusal) return refusal;
    const batch = r.value!;
    processed += batch.processed;
    batches++;
    remaining = batch.remaining;
    if (batch.remaining === 0) return done('COMPLETE', { processed, batches, remaining: 0, observation: 'Empty at its final snapshot; later writes can add pending rows.' });
    if (batch.processed === 0) return done('CONFLICT', { processed, batches, remaining, reason: 'pending rows could not be processed' });
  }
}

/** Read-only full oracle on the same connection: query_only, one read snapshot, no pragma/migration. */
function verify(db: Database): CoverageJobResult {
  db.exec('PRAGMA query_only = ON');
  db.exec('BEGIN');
  try {
    const condition = coverageStoreCondition(db, true);
    if (condition.state === 'absent' || condition.state === 'needs_build' || condition.state === 'unknown') {
      return done('REFUSED', { condition });
    }
    const v = verifyCoverage(db);
    const report = { intent: condition.state === 'disabled' ? 'disabled' : 'enabled', clean_rows_checked: v.rows_checked, pending: v.pending,
      mismatched_rows: v.mismatch_total, orphan_posting_rows: v.orphan_posting_rows, sample: v.mismatched_rows };
    if (v.mismatch_total > 0) return done('MISMATCH', report);
    if (v.pending > 0) return done('NOT_READY', { ...report, reason: 'pending rows remain; run the build' });
    if (condition.state === 'disabled') return done('NOT_READY', { ...report, reason: 'word-match index is disabled' });
    return done('READY', report);
  } finally {
    try { db.exec('ROLLBACK'); } catch { /* read transaction already ended */ }
  }
}
