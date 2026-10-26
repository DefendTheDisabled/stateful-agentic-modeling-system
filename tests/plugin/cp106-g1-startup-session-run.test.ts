/**
 * CP-stm-106 G1 regression R-1 — the window-start session-index run must not be skipped because the
 * embedding recovery runtime's pending-only session drain took the same single-flight key first.
 *
 * The defect (bdc0a00): file startup (setTimeout 0) calls `resume('startup')` on the recovery runtime as
 * soon as its scan completes; the resumer's session leg (`resumePending`) starts a pending-only run under
 * the 'session-index-run' key. When certified rows are pending and the batch embedding is still out, that
 * run holds the key when the plugin's 100 ms startup timer calls `start('startup')`, which then returns
 * 'background_running' and is never retried: this window's classification, catch-up and cleanup are lost
 * until maintenance. Positive control: on bdc0a00 the catch-up assertion below times out.
 *
 * Confusable negative: with no pending rows the pending-only run finds nothing and releases the key at
 * once, so the startup run proceeds on both trees; that arm must pass before and after the fix.
 *
 * Author: Partner-Opus 2026-10-26 (CP-stm-106 G1).
 */

import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import { ProvenanceMockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { createOpenCodeTestDb, seedOpenCodeData, PROJECT_IDS, SESSION_IDS } from '../session/session-test-helpers.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

const count = (db: Database, sql: string): number => db.query<{ c: number }, []>(sql).get()!.c;

async function waitFor(check: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function pointOpenCodeProjectAt(sessionDbPath: string, projectPath: string): void {
  if (!existsSync(sessionDbPath)) {
    const oc = createOpenCodeTestDb();
    seedOpenCodeData(oc, { includeSystemMessage: false });
    oc.exec(`VACUUM INTO '${sessionDbPath.replace(/'/g, "''")}'`);
    oc.close();
  }
  const oc = new Database(sessionDbPath);
  oc.prepare('UPDATE project SET worktree = ? WHERE id = ?').run(projectPath.replace(/\\/g, '/'), PROJECT_IDS.MAIN);
  // CP-stm-094 E: a fresh project certifies only sessions whose directory is this project's.
  oc.prepare('UPDATE session SET directory = ? WHERE project_id = ?').run(projectPath, PROJECT_IDS.MAIN);
  oc.close();
}

/** A message OpenCode wrote while no SAMS window ran: only a startup (or maintenance) catch-up indexes it. */
function addOfflineMessage(sessionDbPath: string, id: string, text: string): void {
  const oc = new Database(sessionDbPath);
  try {
    const at = Date.now();
    oc.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(id, SESSION_IDS.S1, at, at, JSON.stringify({ role: 'user' }));
    oc.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`part_${id}`, id, SESSION_IDS.S1, at, at, JSON.stringify({ type: 'text', text }));
  } finally { oc.close(); }
}

describe.skipIf(!VEC_AVAILABLE)('CP-stm-106 G1 R-1 — the startup session-index run survives the recovery pending drain', () => {
  for (const withPending of [true, false]) {
    test(`${withPending ? 'pending rows and a slow embedder' : 'control: no pending rows'}: the startup catch-up indexes an offline message`, async () => {
      const layout = getCurrentIsolationLayout();
      const projectPath = join(layout.workspace, `cp106-g1-r1-${withPending ? 'pending' : 'control'}-${crypto.randomUUID().slice(0, 8)}`);
      mkdirSync(join(projectPath, '.state'), { recursive: true });
      // A file, so file startup completes at once and calls resume('startup') before the 100 ms session timer.
      writeFileSync(join(projectPath, 'notes.md'), '# Notes\n\nA small file for the file-index startup.\n');
      pointOpenCodeProjectAt(layout.sessionDb, projectPath);

      // 1. A first window indexes and embeds the session history, then closes.
      let state: SAMSPluginState | null = initializeTestPlugin({ projectPath, embeddingProvider: new ProvenanceMockEmbeddingProvider() });
      try {
        const db = state.db!;
        await waitFor(() => count(db, 'SELECT COUNT(*) AS c FROM session_message_embeddings') > 0
          && count(db, "SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status <> 'complete'") === 0,
          'the first window to index and embed');
      } finally { shutdownPlugin(state); state = null; }

      // 2. While no window runs: rows left pending (an outage or a disposed drain's reset claims) and a new message.
      const marker = `wombatcatchup${withPending ? 'p' : 'c'}`;
      const between = new Database(join(projectPath, '.state', 'sams.db'));
      try {
        if (withPending) between.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      } finally { between.close(); }
      addOfflineMessage(layout.sessionDb, `msg_${marker}`, `An offline message about the ${marker}.`);

      // 3. The next window: its embedder is slow, so a pending-only drain started first would still hold the key.
      const slow = new ProvenanceMockEmbeddingProvider();
      slow.setDelay(1_500);
      state = initializeTestPlugin({ projectPath, embeddingProvider: slow });
      try {
        const db = state.db!;
        await waitFor(() => count(db, `SELECT COUNT(*) AS c FROM session_content_fts WHERE content LIKE '%${marker}%'`) > 0,
          'the startup catch-up to index the offline message', 10_000);
        await waitFor(() => count(db, "SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status <> 'complete'") === 0,
          'every row, including the leftover pending rows, to be embedded', 15_000);
      } finally { shutdownPlugin(state); }
    }, 60_000);
  }
});

/**
 * CP-stm-106 G1 M1 (cross-family review, Associate-GPT ses_e87a0c25affe, relay 2026-10-26T08-51 Appendix A, verbatim):
 * a PEER instance's pending-only recovery run can hold the shared 'session-index-run' key when a new instance
 * starts. On e43ff41 the new instance's single start('startup') returned 'background_running' and its catch-up
 * was lost (peerPending=true fails); the no-contender control passes on both trees.
 */
describe.skipIf(!VEC_AVAILABLE)('reviewer R-1 peer pending-only contender', () => {
  for (const peerPending of [false, true]) test(`peer pending-only contender=${peerPending}: new startup still catches up`, async () => {
    const { getEmbeddingRecovery } = await import('../../src/lifecycle/embedding-recovery.js');
    const { singleFlightHolder } = await import('../../src/core/single-flight-registry.js');
    const layout = getCurrentIsolationLayout();
    const projectPath = join(layout.workspace, `reviewer-peer-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(join(projectPath, '.state'), { recursive: true });
    writeFileSync(join(projectPath, 'notes.md'), '# Notes\nA small file.\n');
    pointOpenCodeProjectAt(layout.sessionDb, projectPath);
    const provider = new ProvenanceMockEmbeddingProvider();
    const first = initializeTestPlugin({ projectPath, embeddingProvider: provider });
    let second: SAMSPluginState | null = null;
    try {
      await waitFor(() => count(first.db!, 'SELECT COUNT(*) AS c FROM session_message_embeddings') > 0
        && count(first.db!, "SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status <> 'complete'") === 0,
        'first startup to complete');
      await getEmbeddingRecovery(first.db!)!.whenIdle();
      await waitFor(() => count(first.db!, "SELECT COUNT(*) AS c FROM project_meta WHERE key='session_index_last_full_run'") > 0
        && singleFlightHolder('session-index-run', join(projectPath, '.state', 'sams.db')) === null,
        'first FULL startup summary and released key');
      let pending: Promise<unknown> | null = null;
      if (peerPending) {
        provider.setDelay(1_500);
        first.db!.exec("UPDATE session_message_embeddings SET embedding_status='pending'");
        pending = getEmbeddingRecovery(first.db!)!.resume('maintenance');
        await waitFor(() => count(first.db!, "SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status='in_progress'") > 0,
          'peer pending-only run to acquire and claim');
      }
      const marker = `reviewerpeercatchup${peerPending ? 'p' : 'c'}`;
      addOfflineMessage(layout.sessionDb, `msg_${marker}`, `An offline message about ${marker}.`);
      second = initializeTestPlugin({ projectPath, embeddingProvider: new ProvenanceMockEmbeddingProvider() });
      await pending;
      const run = first.db!.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='session_index_last_run'").get();
      console.log('reviewer-peer-completed', JSON.stringify({ peerPending,
        indexed: count(second.db!, `SELECT COUNT(*) AS c FROM session_content_fts WHERE content LIKE '%${marker}%'`),
        runSteps: run ? JSON.parse(run.value).steps : null,
        holderAfterPeer: singleFlightHolder('session-index-run', join(projectPath, '.state', 'sams.db')) }));
      await waitFor(() => count(second!.db!, `SELECT COUNT(*) AS c FROM session_content_fts WHERE content LIKE '%${marker}%'`) > 0,
        'new startup despite peer pending-only key', 4_000);
    } finally {
      if (second) shutdownPlugin(second);
      shutdownPlugin(first);
    }
  }, 30_000);
});

/**
 * CP-stm-106 G1 M1, the fix's boundary: a startup blocked by a holder that is not a full run (declared
 * 'pending_only', or declared nothing) runs once the key is released; a holder declaring a full run is not
 * duplicated, because that run already classifies and catches up. The holder here is a bare registry lease
 * (the same key any instance's run takes), so the arms differ only in the holder's declared steps.
 */
describe.skipIf(!VEC_AVAILABLE)('CP-stm-106 G1 M1 - a blocked startup demand waits for the key; a full holder is not duplicated', () => {
  for (const detail of ['pending_only', undefined, 'full'] as const) {
    test(`holder declares ${detail ?? 'nothing'}: ${detail === 'full' ? 'no second full run' : 'the startup run follows the release'}`, async () => {
      const { tryAcquireSingleFlight } = await import('../../src/core/single-flight-registry.js');
      const layout = getCurrentIsolationLayout();
      const projectPath = join(layout.workspace, `cp106-g1-m1-${detail ?? 'undeclared'}-${crypto.randomUUID().slice(0, 8)}`);
      mkdirSync(join(projectPath, '.state'), { recursive: true });
      writeFileSync(join(projectPath, 'notes.md'), '# Notes\nA small file.\n');
      pointOpenCodeProjectAt(layout.sessionDb, projectPath);
      const marker = `m1holder${(detail ?? 'none').replace('_', '')}`;
      addOfflineMessage(layout.sessionDb, `msg_${marker}`, `An offline message about ${marker}.`);
      const peer = tryAcquireSingleFlight('session-index-run', join(projectPath, '.state', 'sams.db'), 'test-peer', detail);
      expect(peer).not.toBeNull();
      const state = initializeTestPlugin({ projectPath, embeddingProvider: new ProvenanceMockEmbeddingProvider() });
      const fullRuns = (): number => count(state.db!, "SELECT COUNT(*) AS c FROM project_meta WHERE key='session_index_last_full_run'");
      const indexed = (): number => count(state.db!, `SELECT COUNT(*) AS c FROM session_content_fts WHERE content LIKE '%${marker}%'`);
      try {
        // The 100 ms startup timer fires while the key is held.
        await new Promise(resolve => setTimeout(resolve, 1_500));
        expect([fullRuns(), indexed()]).toEqual([0, 0]);
        peer!.release();
        if (detail === 'full') {
          await new Promise(resolve => setTimeout(resolve, 1_500));
          expect([fullRuns(), indexed()]).toEqual([0, 0]);
        } else {
          await waitFor(() => fullRuns() > 0 && indexed() > 0, 'the deferred startup run after the release', 10_000);
          const summary = state.db!.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='session_index_last_full_run'").get()!;
          expect(JSON.parse(summary.value)).toMatchObject({ trigger: 'startup', steps: 'full' });
        }
      } finally {
        peer?.release();
        shutdownPlugin(state);
      }
    }, 30_000);
  }
});