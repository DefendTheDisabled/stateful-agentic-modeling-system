import { expect, test } from 'bun:test';
import { createSessionIndexRunner, SESSION_INDEX_LAST_FULL_RUN_KEY, SESSION_INDEX_LAST_RUN_KEY } from '../../src/session/session-index-run.js';
import { createOwnerToken, releaseSingleFlightOwner, tryAcquireSingleFlight } from '../../src/core/single-flight-registry.js';
import { createOpenCodeTestDb, testOwnership } from './session-test-helpers.js';
import type { Database } from 'bun:sqlite';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

if (recoveryContract()) {
const { writerDb, seedSession, WriterProvider, status } = await import('../fixtures/cp106-writer-fixture.js');

test('pending-only runner never reads OpenCode/classifies/catches up/reindexes complete rows and preserves last full summary/cursor', async () => {
  const db = writerDb(), oc = createOpenCodeTestDb(), abort = new AbortController(), owner = createOwnerToken('cp106-session');
  let foreignReads = 0;
  const noReads = new Proxy(oc, { get() { foreignReads++; throw new Error('pending-only touched producing store'); } });
  const provider = new WriterProvider(), own = seedSession(db, 'own pending', 0, 'own');
  seedSession(db, 'uncertified pending', 0, 'withheld');
  db.query("UPDATE session_index_directories SET directory_key=NULL WHERE session_id='withheld'").run();
  const complete = seedSession(db, 'already complete', 0, 'completed');
  db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(complete);
  db.query("INSERT INTO project_meta(key,value) VALUES (?,?),(?,?)").run(SESSION_INDEX_LAST_FULL_RUN_KEY, 'retained-full-record', 'session_embedding_cursor', '42');
  const runner = createSessionIndexRunner({ samsDb: db, sessionDb: noReads, dbPath: 'cp106-session-only',
    ownership: testOwnership(), embeddingProvider: provider, vecAvailable: true, signal: abort.signal, owner,
    sliceOptions: { sleep: async () => {} } });
  try {
    expect(typeof runner.resumePending).toBe('function');
    expect(await runner.resumePending()).toBe(1);
    expect(foreignReads).toBe(0);
    expect(status(db, 'vec_session_messages', own)).toBe('complete');
    expect(status(db, 'vec_session_messages', complete)).toBe('complete');
    expect(provider.batchCalls.flat()).toEqual(['own pending']);
    const summary = JSON.parse(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_RUN_KEY)!.value);
    expect(summary.steps).toBe('pending_only'); expect(summary.classification.ran).toBe(false);
    expect(summary.batch.fetches).toBe(0); expect(summary.cleanup.ran).toBe(false);
    expect(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_FULL_RUN_KEY)?.value).toBe('retained-full-record');
    expect(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()?.value).toBe('42');
  } finally { abort.abort(); releaseSingleFlightOwner(owner); db.close(); oc.close(); }
});
test('pending-only shares full-run single-flight rather than bypassing an existing project owner; disposal creates no summary', async () => {
  const db = writerDb(), oc = createOpenCodeTestDb(), abort = new AbortController(), provider = new WriterProvider(); seedSession(db);
  const owner = createOwnerToken('cp106-owner'), competing = createOwnerToken('startup-holder'), path = 'cp106-competing';
  const runner = createSessionIndexRunner({ samsDb: db, sessionDb: oc, dbPath: path, ownership: testOwnership(),
    embeddingProvider: provider, vecAvailable: true, signal: abort.signal, owner, sliceOptions: { sleep: async () => {} } });
  const lease = tryAcquireSingleFlight('session-index-run', path, competing)!;
  try {
    expect(await runner.resumePending()).toBe(0); expect(provider.batchCalls).toEqual([]);
    lease.release(); expect(await runner.resumePending()).toBe(1);
    db.query('DELETE FROM project_meta WHERE key=?').run(SESSION_INDEX_LAST_RUN_KEY);
    abort.abort(); expect(await runner.resumePending()).toBe(0);
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_RUN_KEY)).toBeNull();
  } finally { lease.release(); releaseSingleFlightOwner(owner); releaseSingleFlightOwner(competing); db.close(); oc.close(); }
});
test('certified pending text can drain without a producing-store handle; full start remains fail-closed', async () => {
  const db = writerDb(), abort = new AbortController(), owner = createOwnerToken('cp106-no-source');
  const id = seedSession(db), provider = new WriterProvider();
  const runner = createSessionIndexRunner({ samsDb: db, sessionDb: null, ownership: null,
    dbPath: 'cp106-no-producing-store', embeddingProvider: provider, vecAvailable: true, signal: abort.signal,
    owner, sliceOptions: { sleep: async () => {} } });
  try {
    expect(runner.start('startup')).toBe('skipped_no_session_db');
    expect(await runner.resumePending()).toBe(1); expect(status(db, 'vec_session_messages', id)).toBe('complete');
    expect(provider.batchCalls).toHaveLength(1);
  } finally { abort.abort(); releaseSingleFlightOwner(owner); db.close(); }
});
test('ordinary full runner still classifies/catches up/drains and records full health', async () => {
  const db = writerDb(), oc = createOpenCodeTestDb(), abort = new AbortController(), owner = createOwnerToken('cp106-full');
  const id = seedSession(db), provider = new WriterProvider();
  const runner = createSessionIndexRunner({ samsDb: db, sessionDb: oc, ownership: testOwnership(),
    dbPath: 'cp106-full-preservation', embeddingProvider: provider, vecAvailable: true, signal: abort.signal,
    owner, sliceOptions: { sleep: async () => {} } });
  try {
    expect(runner.start('startup')).toBe('background_started'); await runner.whenIdle();
    expect(status(db, 'vec_session_messages', id)).toBe('complete');
    const summary = JSON.parse(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(SESSION_INDEX_LAST_FULL_RUN_KEY)!.value);
    expect(summary.steps).toBe('full'); expect(summary.classification.ran).toBe(true);
    expect(summary.batch.fetches).toBeGreaterThan(0); expect(summary.drain.embedded).toBe(1);
  } finally { abort.abort(); releaseSingleFlightOwner(owner); db.close(); oc.close(); }
});
}
