import { expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { Activation } from '../../src/host/v2/activation.js';
import { createSessionIndexer, indexProgress } from '../../src/host/v2/session-index.js';
import { SESSION_INDEX_LAST_FULL_RUN_KEY, SESSION_INDEX_LAST_RUN_KEY } from '../../src/session/session-index-contract.js';
import { createOwnerToken, releaseSingleFlightOwner, tryAcquireSingleFlight } from '../../src/core/single-flight-registry.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

/**
 * CP-stm-106 pending recovery of session rows, on the ACTUAL v2 indexer (E1-B: the v1 runner's `resumePending` is
 * retired). The pending-only leg reads no host store, so it needs no host fixture: the store getter throws if anything
 * asks for one. Native runs over a host store: tests/host/v2/p7-index.test.ts.
 */
function pendingIndexer(db: Database, provider: unknown, key: string) {
  const activation = new Activation(key);
  const state = { db, dbPath: key, vecAvailable: true, backgroundEmbeddingProvider: provider } as unknown as SAMSPluginState;
  const runner = createSessionIndexer(state, activation, () => { throw new Error('pending-only touched the host store'); });
  return { activation, runner };
}

if (recoveryContract()) {
const { writerDb, seedSession, WriterProvider, status } = await import('../fixtures/cp106-writer-fixture.js');

test('pending-only (v2 indexer) embeds only certified-own pending rows, reads no host store and leaves the legacy run records, cursor and native progress alone', async () => {
  const db = writerDb();
  const provider = new WriterProvider(), own = seedSession(db, 'own pending', 0, 'own');
  seedSession(db, 'uncertified pending', 0, 'withheld');
  db.query("UPDATE session_index_directories SET directory_key=NULL WHERE session_id='withheld'").run();
  const complete = seedSession(db, 'already complete', 0, 'completed');
  db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(complete);
  db.query("INSERT INTO project_meta(key,value) VALUES (?,?),(?,?)").run(SESSION_INDEX_LAST_FULL_RUN_KEY, 'retained-full-record', 'session_embedding_cursor', '42');
  const { activation, runner } = pendingIndexer(db, provider, 'cp106-session-only');
  try {
    expect(typeof runner.resumePending).toBe('function');
    expect(await runner.resumePending()).toBe(1);
    expect(status(db, 'vec_session_messages', own)).toBe('complete');
    expect(status(db, 'vec_session_messages', complete)).toBe('complete');
    expect(provider.batchCalls.flat()).toEqual(['own pending']);
    expect(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_FULL_RUN_KEY)?.value).toBe('retained-full-record');
    expect(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()?.value).toBe('42');
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_RUN_KEY)).toBeNull();
    expect(indexProgress(db)).toBeNull();
  } finally { await activation.cleanup(); db.close(); }
});
test('pending-only (v2 indexer) shares the project single-flight key rather than bypassing an existing owner; a disposed activation does nothing', async () => {
  const db = writerDb(), provider = new WriterProvider(); seedSession(db);
  const competing = createOwnerToken('startup-holder'), path = 'cp106-competing';
  const { activation, runner } = pendingIndexer(db, provider, path);
  const lease = tryAcquireSingleFlight('session-index-run', path, competing)!;
  try {
    expect(await runner.resumePending()).toBe(0); expect(provider.batchCalls).toEqual([]);
    lease.release(); expect(await runner.resumePending()).toBe(1);
    await activation.cleanup(); expect(await runner.resumePending()).toBe(0);
    expect(provider.batchCalls).toHaveLength(1);
    expect(indexProgress(db)).toBeNull();
  } finally { lease.release(); releaseSingleFlightOwner(competing); await activation.cleanup(); db.close(); }
});
test('certified pending text drains without a host store; a full start with no readable store fails closed (unavailable, nothing indexed)', async () => {
  const db = writerDb();
  const id = seedSession(db), provider = new WriterProvider();
  const { activation, runner } = pendingIndexer(db, provider, 'cp106-no-producing-store');
  try {
    expect(await runner.resumePending()).toBe(1); expect(status(db, 'vec_session_messages', id)).toBe('complete');
    expect(provider.batchCalls).toHaveLength(1);
    expect(runner.start('startup')).toBe('background_started'); await runner.whenIdle();
    expect(indexProgress(db)).toMatchObject({ state: 'unavailable' });
    expect(provider.batchCalls).toHaveLength(1);
  } finally { await activation.cleanup(); db.close(); }
});
}
