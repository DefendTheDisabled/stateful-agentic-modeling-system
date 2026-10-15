/** Integration-3 S-1: recorded background-run health is visible without writes. */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getStatus } from '../../src/read/status.js';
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
    drain: { write_failed: false, claims_stranded: 0 },
  });
});
