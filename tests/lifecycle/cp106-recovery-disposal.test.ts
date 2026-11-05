import { expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { backfillFileEmbeddings } from '../../src/files/indexer.js';
import { embedPendingChunks } from '../../src/session/session-embeddings.js';
import { createSliceController } from '../../src/session/background-slice.js';
import { FileWatcher } from '../../src/files/watcher.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

if (recoveryContract()) {
const { WriterProvider, writerDb, seedState, seedReadyFile, seedSession, status } = await import('../fixtures/cp106-writer-fixture.js');
// CP-stm-111: the file drain claims only a READY source's chunks, so the files family seeds one through the real producer.

function guard(db: Database, signal: AbortSignal) {
  let late = 0;
  const proxy = new Proxy(db, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      if (signal.aborted) { late++; throw new Error(`late DB call: ${String(key)}`); }
      return value.apply(target, args);
    };
  } });
  return { db: proxy, late: () => late };
}
function gateProvider() {
  const provider = new WriterProvider(); let release!: () => void, entered!: () => void;
  const arrived = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  provider.beforeReturn = async () => { entered(); await gate; };
  return { provider, arrived, release };
}
for (const family of ['state', 'files', 'sessions'] as const) {
  test(`${family}: abort during inference performs ZERO DB access after disposal; live control completes`, async () => {
    for (const disposed of [false, true]) {
      const raw = writerDb(), abort = new AbortController(), checked = guard(raw, abort.signal), p = gateProvider();
      const id = family === 'state' ? seedState(raw).id : family === 'files' ? seedReadyFile(raw) : seedSession(raw);
      const table = family === 'state' ? 'vec_state_entries' : family === 'files' ? 'vec_project_files' : 'vec_session_messages';
      const run = family === 'state' ? backfillStateEntryEmbeddings(checked.db, p.provider, 16, { signal: abort.signal })
        : family === 'files' ? backfillFileEmbeddings(checked.db, p.provider, 16, { signal: abort.signal })
          : embedPendingChunks(checked.db, p.provider, 16, createSliceController({ signal: abort.signal }));
      await p.arrived;
      expect(status(raw, table, id)).toBe('in_progress');
      if (disposed) { abort.abort(); raw.close(); }
      p.release();
      if (disposed && family === 'sessions') await expect(run).rejects.toThrow('aborted');
      else expect(await run).toBe(disposed ? 0 : 1);
      expect(checked.late()).toBe(0);
      if (!disposed) { expect(status(raw, table, id)).toBe('complete'); raw.close(); }
    }
  });
}
test('already-aborted state/file entry checks do not even read admission or claim a row', async () => {
  const raw = writerDb(), abort = new AbortController(); abort.abort();
  const checked = guard(raw, abort.signal), p = new WriterProvider();
  expect(await backfillStateEntryEmbeddings(checked.db, p, 16, { signal: abort.signal })).toBe(0);
  expect(await backfillFileEmbeddings(checked.db, p, 16, { signal: abort.signal })).toBe(0);
  expect(checked.late()).toBe(0); expect(p.batchCalls).toEqual([]); raw.close();
});
test('session result-slice disposal leaves unwritten claims for restart, but ordinary yield failure still releases them', async () => {
  for (const disposed of [false, true]) {
    const raw = writerDb(), abort = new AbortController(), checked = guard(raw, abort.signal), p = new WriterProvider();
    seedSession(raw, 'one', 0); seedSession(raw, 'two', 1);
    const slicer = createSliceController({ budgetMs: 0, signal: abort.signal, sleep: async () => {
      if (disposed) { abort.abort(); raw.close(); } else throw new Error('ordinary yield failure');
    } });
    await expect(embedPendingChunks(checked.db, p, 16, slicer)).rejects.toThrow(disposed ? 'aborted' : 'ordinary yield failure');
    expect(checked.late()).toBe(0);
    if (!disposed) {
      const rows = raw.query<{ embedding_status: string }, []>('SELECT embedding_status FROM session_message_embeddings ORDER BY id').all();
      expect(rows.map(row => row.embedding_status).sort()).toEqual(['complete', 'pending']); raw.close();
    }
  }
});
test('watcher.stop aborts the producer itself before a late result can touch a closed DB', async () => {
  const raw = writerDb(), abort = new AbortController(), checked = guard(raw, abort.signal), p = gateProvider(); seedReadyFile(raw);
  const watcher = new FileWatcher({ db: checked.db, projectPath: createIsolatedTestDir('cp106-watch-stop-'),
    includePatterns: [], excludePatterns: [], codeExtensions: [], categorySuffixes: {}, authorityPatterns: {},
    embeddingProvider: p.provider, vecAvailable: true, signal: abort.signal });
  const run = watcher.resumePendingEmbeddings(); await p.arrived;
  abort.abort(); raw.close(); p.release(); expect(await run).toBe(0); expect(checked.late()).toBe(0);
  // Quiet processing and explicit resumption after stop are also completely inert.
  watcher.processQuietFiles(); expect(await watcher.resumePendingEmbeddings()).toBe(0); expect(checked.late()).toBe(0);
});
}
