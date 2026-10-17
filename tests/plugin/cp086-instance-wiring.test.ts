/**
 * Integration-3 S-2: permanent A/B probes and handler-to-backup owner/signal coverage.
 * Author: Assistant-Sonnet 2026-10-15T15:49-05:00; integrated by Partner-GPT 2026-10-15T16:02-05:00.
 * A kills M1 on ordinary/excluded first turns; B cuts I1/I2/I3; C cuts M8/M9 at launch.
 * Compare with the instance's own values, not mere presence or two absent values.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { MessageHandler } from '../../src/plugin/message.js';
import type { OpenCodeMessage } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import type { BackupLaunch, BackupWorkerLike } from '../../src/lifecycle/backup-launcher.js';
import { singleFlightHolder } from '../../src/core/single-flight-registry.js';
import type { SessionIndexRunStarter } from '../../src/session/session-index-run.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

function userMessage(agent: string, sessionID: string): OpenCodeMessage {
  return {
    info: { id: `u-${sessionID}`, sessionID, role: 'user', agent },
    parts: [{ type: 'text', text: 'Ordinary authored prompt' }],
  };
}

/** A backup Worker that never reports a result: only disposal can settle its job. */
class IdleWorker implements BackupWorkerLike {
  readonly posted: unknown[] = [];
  terminated = 0;
  postMessage(message: unknown): void { this.posted.push(message); }
  addEventListener(): void { /* no event ever arrives */ }
  terminate(): void { this.terminated++; }
}

describe('A - a due first turn hands maintenance Task 5/6 the session-index run starter', () => {
  let db: Database;
  let sessionDb: Database;

  beforeEach(() => {
    db = createTestDb().db;
    sessionDb = new Database(':memory:'); // never read: the starter is a spy
    seedProjectMeta(db, 'cp086-wiring');
    db.exec("UPDATE project_meta SET value = '19' WHERE key = 'session_counter'");
  });

  afterEach(() => { sessionDb.close(); cleanupDb(db); });

  // The excluded CP-082 A7 path and the ordinary first-call path share runStartupMaintenance.
  for (const agent of ['associate-fresh', 'build']) {
    test(`${agent}: Task 5 starts the maintenance run and Task 6 credits it`, async () => {
      const calls: unknown[][] = [];
      const starter: SessionIndexRunStarter = (...args) => { calls.push(args); return 'background_started'; };
      const handler = new MessageHandler({
        db, sessionManager: new SessionManager(), projectPath: '/cp086/wiring', embeddingProvider: null,
        resolvedConfig: CONFIG_DEFAULTS, vecAvailable: true,
        backupConfig: { ...getDefaultBackupConfig(), enabled: false }, sessionDb,
        opencodeProjectId: 'cp086-opencode-project', startSessionIndexRun: starter,
      });
      await handler.handleTransform({}, { messages: [userMessage(agent, `cp086-wiring-${agent}`)] });
      const row = db.prepare("SELECT value FROM project_meta WHERE key = 'last_maintenance_result'").get() as { value: string } | null;
      expect(row, 'the due first turn ran no maintenance').not.toBeNull();
      const recorded = JSON.parse(row!.value) as { tasks_run: string[]; tasks_skipped: string[] };
      const context = JSON.stringify(recorded);
      expect(calls).toEqual([['maintenance']]);
      expect(recorded.tasks_run, context).toContain('session_indexing_backfill:background_started');
      expect(recorded.tasks_run, context).toContain('session_orphan_cleanup:in_session_index_run');
    }, 30_000);
  }
});

describe('instance wiring through initializePlugin (B, C)', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) { shutdownPlugin(state); state = null; } });

  function startInstance(label: string): SAMSPluginState {
    const live = initializeTestPlugin({ projectPath: createIsolatedTestDir(`cp086-wiring-${label}-`), embeddingProvider: null });
    state = live;
    return live;
  }

  /** Drive the existing private entry as the backup-worker suite does; no first-turn wait. */
  function launchInstanceBackup(label: string): {
    live: SAMSPluginState; worker: IdleWorker; launch: BackupLaunch | null; dbFile: string;
  } {
    const live = startInstance(label), db = live.db!;
    db.exec(`INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
      VALUES ('cp086-wiring-entry', 'observation', 'Wiring entry', 'An active entry makes the bootstrap backup due.', 'agent', 'pending')`);
    const worker = new IdleWorker(), handler = live.messageHandler!;
    handler['deps'].backupWorkerFactory = () => worker;
    const { context } = live.sessionManager.getOrCreateSession(db, `cp086-wiring-${label}`, live.projectPath);
    handler['runStartupBackup'](context);
    return { live, worker, launch: handler['lastBackupLaunch'], dbFile: db.filename };
  }

  test('B: the instance runner, owner token and disposal signal reach the MessageHandler (I1, I2, I3)', () => {
    const live = startInstance('deps'), handler = live.messageHandler!, deps = handler['deps'];
    expect(typeof deps.startSessionIndexRun).toBe('function');
    const start = spyOn(live.sessionIndexRunner!, 'start').mockImplementation(() => 'background_running');
    try {
      expect(deps.startSessionIndexRun!('maintenance', { cleanupOnly: true })).toBe('background_running');
      expect(start.mock.calls).toEqual([['maintenance', { cleanupOnly: true }]]);
    } finally { start.mockRestore(); }
    expect(live.owner, 'the instance has an owner token').toBeTruthy();
    expect(deps.backupOwner).toBe(live.owner);
    expect(handler['backupOwner']).toBe(live.owner!);
    const signal = live.backgroundAbort!.signal;
    expect(deps.backgroundSignal).toBe(signal);
    expect(signal.aborted).toBe(false);
    state = null;
    shutdownPlugin(live);
    expect(signal.aborted).toBe(true);
  }, 30_000);

  test('C: the backup job is registered under the instance owner, not a handler-local or foreign token (M9, I2)', () => {
    const { live, launch, dbFile } = launchInstanceBackup('owner');
    expect(launch?.status, JSON.stringify(launch?.parts)).toBe('started');
    expect(live.owner, 'the instance has an owner token').toBeTruthy();
    expect(singleFlightHolder('backup', dbFile)).toBe(live.owner!);
  }, 30_000);

  test('C: disposing the instance terminates the backup Worker and settles the job (M8, I3)', async () => {
    const { live, worker, launch } = launchInstanceBackup('signal');
    expect(launch?.status, JSON.stringify(launch?.parts)).toBe('started');
    expect(worker.posted).toHaveLength(1);
    expect(worker.terminated).toBe(0);
    state = null;
    shutdownPlugin(live);
    // A cut signal fails before awaiting the never-reporting fake Worker, rather than hanging.
    expect(worker.terminated).toBe(1);
    expect(await launch!.done).toMatchObject({ status: 'failed', reason: 'disposed' });
  }, 30_000);
});
