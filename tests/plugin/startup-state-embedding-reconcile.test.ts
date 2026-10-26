/**
 * CP-stm-080 Part C — the STARTUP state-entry drain reconciles false-`complete` rows first.
 *
 * Real integration through `initializePlugin` (via the isolated test fixture: XDG/OpenCode
 * config, session DB and temp paths all resolve inside the supervisor's owned run root), with an
 * injected mock provider so no broker is composed. A pre-existing project database holds one
 * active entry that claims `complete` but has no vec0 row. The deferred (200 ms) startup drain
 * claims only `pending` rows, so the entry is repaired only if reconciliation runs BEFORE that
 * drain in the same callback: reconciling after the drain, or not at all, leaves it unembedded.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
// CP-stm-106 G1 (§2.4.3): a stored vector needs full attribution (binding + manifests) admitted for the mode;
// the unattributed MockEmbeddingProvider's vectors stay pending. Same deterministic vectors, attributed.
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

let state: SAMSPluginState | null = null;

afterEach(() => {
  shutdownPlugin(state ?? undefined);
  state = null;
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return predicate();
}

/** Pre-create the project DB (with vec0) holding one entry, as an existing installation would. */
function seedProject(prefix: string, entryId: string, content: string, status: string): string {
  const projectPath = createIsolatedTestDir(prefix);
  const stateDir = join(projectPath, '.state');
  mkdirSync(stateDir, { recursive: true });
  const pre = new Database(join(stateDir, 'sams.db'));
  try {
    expect(loadExtensions(pre).vecLoaded).toBe(true);
    initializeProjectDatabase(pre);
    applyVecSchema(pre);
    pre.prepare(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
      VALUES (?, 'working_model', ?, ?, 'agent', ?)
    `).run(entryId, entryId, content, status);
  } finally {
    pre.close();
  }
  return projectPath;
}

async function startAndAwaitVector(projectPath: string, entryId: string, content: string): Promise<void> {
  const provider = new MockEmbeddingProvider();
  state = initializeTestPlugin({ projectPath, embeddingProvider: provider });
  expect(state.vecAvailable).toBe(true);
  const liveDb = state.db!;
  const id = (liveDb.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
  const hasVector = () => liveDb.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(id) !== null;
  expect(hasVector()).toBe(false);

  expect(await waitFor(hasVector, 3_000)).toBe(true);
  expect(provider.embedDocumentBatchCalls.some(batch => batch.includes(content))).toBe(true);
  const row = liveDb.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(id) as { embedding_status: string };
  expect(row.embedding_status).toBe('complete');
}

describe('CP-stm-080 Part C — startup drain', () => {
  test('fixture control: a pre-existing pending entry is embedded by the startup drain', async () => {
    // Calibrates the fixture: if the drain never ran here, the false-complete case below would
    // fail for a reason unrelated to reconciliation.
    const content = 'startup ordinary pending content';
    await startAndAwaitVector(seedProject('cp080-startup-control-', 'startup-pending', content, 'pending'), 'startup-pending', content);
  });

  test('a pre-existing false-complete entry is re-queued and embedded by the startup drain', async () => {
    const content = 'startup false complete content';
    await startAndAwaitVector(
      seedProject('cp080-startup-', 'startup-falsecomplete', content, 'complete'),
      'startup-falsecomplete',
      content,
    );
  });
});
