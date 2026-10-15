/**
 * Integration-3 C-1 / CP-stm-086 audit S4: Task 6 credits only a run Task 5 STARTED.
 * Author: Assistant-Sonnet 2026-10-15T15:49-05:00; integrated by Partner-GPT 2026-10-15T16:02-05:00.
 * The PROBE-D middle row kills MT1; started/deferred rows are its confusable negatives.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import type { SessionIndexRunStart, SessionIndexRunStarter } from '../../src/session/session-index-run.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';

type Call = Parameters<SessionIndexRunStarter>;
interface Row { name: string; backlog: boolean; answers: SessionIndexRunStart[]; calls: Call[]; credited: boolean; tasks: string[] }
const ROWS: Row[] = [
  { name: 'Task 5 started the run: it includes the cleanup, so Task 6 asks for nothing more', backlog: false,
    answers: ['background_started'], calls: [['maintenance']], credited: true,
    tasks: ['session_indexing_backfill:background_started', 'session_orphan_cleanup:in_session_index_run'] },
  { name: 'Task 5 found a run in flight (possibly the startup run, which does no cleanup): Task 6 still asks for a cleanup-only run', backlog: false,
    answers: ['background_running', 'background_running'], calls: [['maintenance'], ['maintenance', { cleanupOnly: true }]], credited: false,
    tasks: ['session_indexing_backfill:background_running', 'session_orphan_cleanup:background_running'] },
  { name: 'Task 5 deferred to the state-entry backlog: Task 6 asks for a cleanup-only run', backlog: true,
    answers: ['background_started'], calls: [['maintenance', { cleanupOnly: true }]], credited: false,
    tasks: ['session_indexing_backfill:deferred_state_queue', 'session_orphan_cleanup:background_started'] },
];

describe('CP-stm-086 maintenance Task 6 - who is credited with the orphan cleanup', () => {
  let db: Database, sessionDb: Database;
  beforeEach(() => { db = createTestDb().db; sessionDb = new Database(':memory:'); seedProjectMeta(db, 'cp086-task6'); });
  afterEach(() => { sessionDb.close(); cleanupDb(db); });
  for (const row of ROWS) {
    test(row.name, async () => {
      if (row.backlog) {
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).not.toBeNull();
        db.prepare("INSERT INTO state_entries (entry_id, type, content, actor_type, embedding_status) VALUES ('cp086-task6-pending', 'observation', 'state content', 'agent', 'pending')").run();
      }
      const calls: Call[] = [];
      const starter: SessionIndexRunStarter = (...args) => { calls.push(args); return row.answers[calls.length - 1] ?? 'skipped_disposed'; };
      const result = await runProgrammaticMaintenance(db, 20, {
        sessionDb, opencodeProjectId: 'cp086-opencode-project', vecAvailable: false, budgetMs: 10_000, startSessionIndexRun: starter,
      });
      expect(result.tasks_skipped).toEqual([]);
      expect(calls).toEqual(row.calls);
      for (const task of row.tasks) expect(result.tasks_run, JSON.stringify(result.tasks_run)).toContain(task);
      expect(result.tasks_run.includes('session_orphan_cleanup:in_session_index_run')).toBe(row.credited);
    });
  }
});
