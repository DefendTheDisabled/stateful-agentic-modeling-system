/**
 * Integration-3 S-1: recorded background-run health is visible without writes.
 * E1-B: the v1 runner that wrote these records is retired, but upgraded stores keep the persisted records and status
 * still reads them. Every case therefore plants a record (the contract's SessionIndexRunSummary shape) and asserts
 * what the reader reports; no case depends on a writer.
 */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getStatus } from '../../src/read/status.js';
import { SESSION_INDEX_LAST_RUN_KEY, type SessionIndexRunSummary } from '../../src/session/session-index-contract.js';
import { fixture, meta, snapshot } from '../fixtures/cp084.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

const healthy = {
  stage: 'A', trigger: 'maintenance', steps: 'full',
  started_at: '2026-10-15T19:00:00.000Z', finished_at: '2026-10-15T19:00:01.000Z',
  duration_ms: 1000, outcome: 'complete',
  drain: { ran: true, passes: 1, embedded: 2, pending_remaining: 0, write_failed: false, claims_stranded: 0 },
};

async function observe(raw: string | undefined, tasksRun = ['session_indexing_backfill:background_started'], tasksSkipped: string[] = []) {
  const { db } = fixture(); opened.push(db);
  meta(db, 'session_counter', '40');
  meta(db, 'last_maintenance_session_index', '40');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: tasksRun, tasks_skipped: tasksSkipped, budget_exceeded: false, duration_ms: 1 }));
  if (raw !== undefined) meta(db, 'session_index_last_run', raw);
  return readReport(db);
}

async function readReport(db: Database) {
  const before = snapshot(db);
  const report = (await getStatus({ readDb: db, federationDb: null, projectPath: 'C:/status-health-fixture', embeddingProvider: null }, {})).projects[0];
  if (!report || !('identity' in report)) throw new Error(`No project report: ${JSON.stringify(report)}`);
  expect(snapshot(db)).toBe(before);
  return report;
}

for (const outcome of ['error', 'deferred_busy']) {
  test(`[CHANGE I3 S-1] reports last session-index outcome ${outcome}`, async () => {
    const report = await observe(JSON.stringify({ ...healthy, outcome }));
    expect(report.anomalies).toContain(`Last session-index run outcome: ${outcome}`);
  });
}

test('[CHANGE I3 S-1] complete outcome does not hide a failed embedding write', async () => {
  const report = await observe(JSON.stringify({ ...healthy, drain: { ...healthy.drain, write_failed: true } }));
  expect(report.anomalies).toContain('Last session-index run failed to write embeddings');
});

test('[CHANGE I3 S-1] complete outcome does not hide stranded claims', async () => {
  const report = await observe(JSON.stringify({ ...healthy, drain: { ...healthy.drain, claims_stranded: 7 } }));
  expect(report.anomalies).toContain('Last session-index run left 7 stranded claims');
});

for (const marker of ['skipped_disposed', 'skipped_no_run_starter']) {
  test(`[CHANGE I3 S-1] flags Task 5 ${marker} in either recorded task list`, async () => {
    const task = `session_indexing_backfill:${marker}`;
    for (const tasks of [{ run: [task], skipped: [] }, { run: [], skipped: [task] }]) {
      const report = await observe(JSON.stringify(healthy), tasks.run, tasks.skipped);
      expect(report.anomalies.some(text => text.includes(task))).toBe(true);
    }
  });
}

const unreadable: Array<[string, string | undefined]> = [
  ['missing', undefined],
  ['invalid JSON', '{'],
  ['null', 'null'],
  ['array', '[]'],
  ['missing health fields', '{}'],
  ['unknown outcome', JSON.stringify({ ...healthy, outcome: 'finished' })],
  ['numeric write_failed', JSON.stringify({ ...healthy, drain: { ...healthy.drain, write_failed: 0 } })],
  ['fractional claims', JSON.stringify({ ...healthy, drain: { ...healthy.drain, claims_stranded: 0.5 } })],
  ['negative claims', JSON.stringify({ ...healthy, drain: { ...healthy.drain, claims_stranded: -1 } })],
  ['string claims', JSON.stringify({ ...healthy, drain: { ...healthy.drain, claims_stranded: '0' } })],
  ['missing drain ran', JSON.stringify({ ...healthy, drain: { ...healthy.drain, ran: undefined } })],
  ['numeric drain ran', JSON.stringify({ ...healthy, drain: { ...healthy.drain, ran: 0 } })],
];
for (const [name, raw] of unreadable) {
  test(`[CHANGE I3 S-1] ${name} last-run record is unknown, never a healthy zero`, async () => {
    const report = await observe(raw);
    // The test calls an API present before this increment; no new export is needed for the red control.
    expect((report.session_index as Record<string, unknown>).last_run).toBe('unknown');
    expect(report.anomalies.some(text => text.startsWith('Session-index last run unknown:'))).toBe(true);
  });
}

test('[PRESERVE I3 S-1] healthy completed run and benign Task 5 starts are not flagged', async () => {
  for (const marker of ['background_started', 'background_running']) {
    const report = await observe(JSON.stringify(healthy), [`session_indexing_backfill:${marker}`]);
    expect(report.anomalies.filter(text => /^(Last session-index run|Session-index last run)/.test(text))).toEqual([]);
    expect(report.anomalies.filter(text => text.includes('session_indexing_backfill'))).toEqual([]);
  }
});

test('[CHANGE I3 S-1] emits the compact recorded health projection, not the full run log', async () => {
  const report = await observe(JSON.stringify({ ...healthy, batch: { oversized_reads: ['not a status payload'] } }));
  expect((report.session_index as Record<string, unknown>).last_run).toEqual({
    trigger: 'maintenance', steps: 'full', finished_at: healthy.finished_at, outcome: 'complete',
    drain: { ran: true, write_failed: false, claims_stranded: 0 },
  });
});

// The cost trace is the same bounded last-run/anomaly region before and after the fix.
function costTrace(name: string, report: Awaited<ReturnType<typeof readReport>>) {
  const text = JSON.stringify({ last_run: report.session_index.last_run,
    anomalies: report.anomalies.filter(note => /session-index|Session-index/.test(note)) });
  console.log('[I3-R1-COST]', JSON.stringify({ name, characters: text.length, estimated_tokens: Math.ceil(text.length / 4), payload: text }));
}

/** A record as the retired v1 runner persisted it for a run without an embedding provider (its drain never ran). */
function persistedRun(steps: 'full' | 'cleanup_only'): SessionIndexRunSummary {
  const at = new Date().toISOString(), full = steps === 'full';
  return {
    stage: 'A', trigger: full ? 'startup' : 'maintenance', steps, started_at: at, finished_at: at, duration_ms: 1, outcome: 'complete',
    cleanup: { ran: !full, orphan_sessions: 0, deleted_rows: 0, deleted_sessions: 0 },
    classification: { ran: full, examined: 0, admitted: 0, withheld: 0, source_absent: 0, reexamined: 0, pending_sessions: null, state: null },
    batch: {
      slices: 0, fetches: 0, fetch_ms_max: 0, fetch_ms_total: 0, fetched: 0, consumed: 0, processed: 0, fts_rows_written: 0,
      skipped: 0, withheld: 0, refused: 0, other_roles: 0, already_indexed: 0,
      oversized_reads: [], oversized_count: 0, oversized_ms_max: 0, oversized_ms_total: 0,
    },
    drain: { ran: false, passes: 0, embedded: 0, pending_remaining: null, write_failed: false, claims_stranded: 0 },
    busy: { deferrals: 0, waited_ms: 0 },
    slices: { count: 0, longest_ms: 0, over_50ms: 0, work_ms: 0, rest_ms: 0 },
  };
}

function healthFixture(): Database {
  const { db } = fixture(); opened.push(db);
  meta(db, 'session_counter', '40'); meta(db, 'last_maintenance_session_index', '40');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false, duration_ms: 1 }));
  return db;
}

test('[CHANGE I3 R-1] a persisted cleanup-only record after a failed full run does not establish indexing health', async () => {
  const db = healthFixture();
  meta(db, SESSION_INDEX_LAST_RUN_KEY, JSON.stringify({ ...healthy, outcome: 'error',
    drain: { ...healthy.drain, write_failed: true, claims_stranded: 3 } }));
  const failed = await readReport(db);
  expect(failed.anomalies).toEqual(expect.arrayContaining(['Last session-index run outcome: error',
    'Last session-index run failed to write embeddings', 'Last session-index run left 3 stranded claims']));
  meta(db, SESSION_INDEX_LAST_RUN_KEY, JSON.stringify(persistedRun('cleanup_only'))); // the cleanup-only run's own record replaces it
  const report = await readReport(db); costTrace('cleanup-only', report);
  const last = report.session_index.last_run as Exclude<typeof report.session_index.last_run, 'unknown'>;
  expect(last.drain).toEqual({ ran: false, write_failed: 'not run', claims_stranded: 'not run' });
  expect((last as any).observation).toBe('Cleanup-only run; indexing health not established.');
  // Normal cleanup is not a new anomaly, and status must not invent the overwritten failure.
  expect(report.anomalies.filter(note => /session-index|Session-index/.test(note))).toEqual([]);
}, 30_000);

test('[CHANGE I3 R-1] a persisted full run without a provider reports an unrun drain, not healthy zeros', async () => {
  const db = healthFixture();
  meta(db, SESSION_INDEX_LAST_RUN_KEY, JSON.stringify(persistedRun('full')));
  const report = await readReport(db); costTrace('full-no-provider', report);
  const last = report.session_index.last_run as Exclude<typeof report.session_index.last_run, 'unknown'>;
  expect(last.drain).toEqual({ ran: false, write_failed: 'not run', claims_stranded: 'not run' });
  expect((last as any).observation).toBe('Embedding drain not run; indexing health not established.');
  expect(report.anomalies.filter(note => /session-index|Session-index/.test(note))).toEqual([]);
}, 30_000);

test('[CHANGE I3 R-1 SF] a single stranded claim is flagged in an explicitly run drain', async () => {
  const report = await observe(JSON.stringify({ ...healthy, drain: { ...healthy.drain, claims_stranded: 1 } }));
  costTrace('single-stranded-claim', report);
  expect(report.anomalies).toContain('Last session-index run left 1 stranded claims');
  expect((report.session_index.last_run as any).drain.ran).toBe(true);
});

test('[CHANGE I3 R-1 SI] a SQLite-format finish time is normalized in an explicitly run drain', async () => {
  const report = await observe(JSON.stringify({ ...healthy, finished_at: '2026-10-15 19:00:01' }));
  costTrace('non-ISO-finish', report);
  expect((report.session_index.last_run as any).finished_at).toBe('2026-10-15T19:00:01.000Z');
  expect((report.session_index.last_run as any).drain.ran).toBe(true);
});
