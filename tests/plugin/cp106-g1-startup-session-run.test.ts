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
