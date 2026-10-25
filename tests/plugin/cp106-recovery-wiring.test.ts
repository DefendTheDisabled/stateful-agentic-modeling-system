import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

if (recoveryContract()) {
const { getEmbeddingRecovery, resumeEmbeddingDrains } = await import('../../src/lifecycle/embedding-recovery.js');
const { WriterProvider, GPU_ATTR, seedState, plant, status } = await import('../fixtures/cp106-writer-fixture.js');
const { meaningUsable, spaceFromAttribution } = await import('../../src/embedding/vector-space.js');

const states: SAMSPluginState[] = [];
afterEach(() => { for (const state of states.splice(0)) shutdownPlugin(state); });
test('initializePlugin wires readDb alias, checks/reinstalls definitions, withholds then resumes affected table through the shared runtime', async () => {
  const projectPath = createIsolatedTestDir('cp106-plugin-'); mkdirSync(join(projectPath, '.state'));
  const pre = new Database(join(projectPath, '.state', 'sams.db'));
  expect(loadExtensions(pre).vecLoaded).toBe(true); expect(initializeProjectDatabase(pre).migrationResult.success).toBe(true); applyVecSchema(pre);
  const id = seedState(pre, 'old plugin content').id; plant(pre, 'vec_state_entries', id, 'old plugin content');
  pre.exec('DROP TRIGGER vp_state_content'); pre.query("UPDATE state_entries SET content='new plugin content' WHERE id=?").run(id); pre.close();
  const provider = new WriterProvider();
  const state = initializeTestPlugin({ projectPath, embeddingProvider: provider }); states.push(state);
  const runtime = getEmbeddingRecovery(state.readDb!)!; expect(runtime).toBe(getEmbeddingRecovery(state.db!)!);
  expect(runtime).not.toBeNull();
  const space = spaceFromAttribution(GPU_ATTR, provider.dimensions, provider.modelId)!;
  expect(meaningUsable(state.readDb!, 'vec_state_entries', space).reason).toBe('checking');
  await resumeEmbeddingDrains(state.readDb!, 'startup');
  expect(status(state.db!, 'vec_state_entries', id)).toBe('complete');
  expect(meaningUsable(state.readDb!, 'vec_state_entries', space).usable).toBe(true);
  shutdownPlugin(state); expect(getEmbeddingRecovery(state.readDb!)).toBeNull();
});
test('synchronous shutdown before timers or during inference leaves no late DB calls, runtime binding or new model attempt', async () => {
  for (const inFlight of [false, true]) {
    const projectPath = createIsolatedTestDir('cp106-plugin-dispose-'), provider = new WriterProvider();
    let release!: () => void, entered!: () => void;
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.beforeReturn = async () => { entered(); await gate; };
    const state = initializeTestPlugin({ projectPath, embeddingProvider: provider }); states.push(state);
    const db = state.db!, runtime = getEmbeddingRecovery(db)!;
    seedState(db);
    let closed = false, late = 0;
    for (const name of ['query', 'prepare', 'exec', 'transaction'] as const) {
      const original = db[name].bind(db);
      (db as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        if (closed) { late++; throw new Error(`DB access after plugin close: ${name}`); }
        return (original as (...args: unknown[]) => unknown)(...args);
      };
    }
    const active = inFlight ? runtime.resume('maintenance') : null;
    if (inFlight) await arrived;
    shutdownPlugin(state); closed = true; release();
    await active; await runtime.whenIdle(); await new Promise(resolve => setTimeout(resolve, 550));
    expect(late).toBe(0); expect(getEmbeddingRecovery(db)).toBeNull();
    expect(provider.batchCalls.length).toBe(inFlight ? 1 : 0);
  }
});
}
