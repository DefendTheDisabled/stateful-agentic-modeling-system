import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { backfillStateEntryEmbeddings } from '../../../src/lifecycle/state-entry-backfill.js';
import { backfillFileEmbeddings } from '../../../src/files/indexer.js';
import { embeddingClaimLease, settlementRegistry, type ClaimTable } from '../../../src/host/v2/settlement.js';
import { tryAcquireSingleFlight, onSingleFlightRelease } from '../../../src/core/single-flight-registry.js';
import { initializePlugin, shutdownPlugin } from '../../../src/plugin/index.js';
import { openReadonly, loadExtensions } from '../../../src/core/database.js';
import { fixture, start, gatedProvider } from './p1-fixtures.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { FILE_INDEX_LAYOUT_VERSION } from '../../../src/constants.js';
import { FileScope } from '../../../src/files/scope.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../../src/files/source-state.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function status(db: Database, table: ClaimTable, id: number) {
  return (db.query(`SELECT embedding_status AS status FROM ${table} WHERE id = ?`).get(id) as { status: string }).status;
}
function stateRows(db: Database) {
  db.exec(`INSERT INTO state_entries (id,entry_id,type,title,content,actor_type,embedding_status) VALUES
    (9101,'cp107-live','observation','live','live content','agent','pending'),
    (9102,'cp107-stranded','observation','stranded','stranded content','agent','in_progress')`);
}
function fileRows(db: Database) {
  // N+2.1 claims only structurally ready current-layout files with bounded UTF-16 spans.
  const scope = new FileScope({ ...CONFIG_DEFAULTS, file_include_patterns: [] });
  const producer = attachFileProducer(db, scope, { startup: true });
  db.exec(`INSERT INTO project_file_manifest (id,file_path,file_hash,file_mtime,file_size,chunk_count,index_status,layout_version,scope_generation)
    VALUES (9101,'held.md','h',1,24,2,'indexed',${FILE_INDEX_LAYOUT_VERSION},${producer.scope_generation});
    INSERT INTO project_files (id,file_id,section_key,section_hash,chunk_index,chunk_content,embedding_status,source_start_utf16,source_end_utf16) VALUES
    (9101,9101,'live','a',0,'live chunk','pending',0,10),(9102,9101,'stranded','b',0,'stranded chunk','in_progress',10,24);
    -- Source guards invalidate the certificate while chunks change; the producer publishes it LAST.
    UPDATE project_file_manifest SET layout_version=${FILE_INDEX_LAYOUT_VERSION},scope_generation=${producer.scope_generation},
      source_revision=source_revision+1 WHERE id=9101`);
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {}, selected_files: 1 });
  expect(publishFileSourceReady(db, producer)).toBe(true);
}

for (const table of ['state_entries', 'project_files'] as const) {
  test(`P1-T4b(f): ACTIVE ${table} acquisition survives successor startup; stranded peer requeues [control: residual-only/state-only]`, async () => {
    const f = fixture(`cp107-active-${table}`);
    const predecessor = start(f);
    cleanups.push(predecessor.activation.cleanup);
    (table === 'state_entries' ? stateRows : fileRows)(predecessor.db);
    const { provider, entered, gate } = gatedProvider();
    cleanups.push(() => gate.resolve());
    const running = predecessor.activation.run(table, () => table === 'state_entries'
      ? backfillStateEntryEmbeddings(predecessor.db, provider, 1, { signal: predecessor.activation.abort.signal, claim: predecessor.host.claim })
      : backfillFileEmbeddings(predecessor.db, provider, 1, { signal: predecessor.activation.abort.signal, claim: predecessor.host.claim }));
    await entered.promise;
    expect(predecessor.activation.admitting).toBe(true); // Cleanup has NOT run.
    expect(status(predecessor.db, table, 9101)).toBe('in_progress');
    expect(settlementRegistry().liveClaims(f.directory + '/.state/../.state/sams.db', table)).toContain(9101);
    expect(settlementRegistry().liveClaims(f.directory + '/other.db', table)).toHaveLength(0);
    const successor = start(f);
    cleanups.push(successor.activation.cleanup);
    expect(status(successor.db, table, 9101)).toBe('in_progress');
    expect(status(successor.db, table, 9102)).toBe('pending');
    await successor.activation.cleanup();
    gate.resolve();
    expect(await running).toBe(1);
    expect(status(predecessor.db, table, 9101)).toBe('complete');
    expect(settlementRegistry().liveClaims(predecessor.state.dbPath, table)).toHaveLength(0);
  });
}

test('P1-T4b: physical claim, successor reset, usable residual DB, real release notifications [controls: release/close-at-bound; skip-reset]', async () => {
  const f = fixture('cp107-residual-claim');
  const events: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const p = start(f, null, (event, detail) => events.push({ event, detail }), 15);
  cleanups.push(p.activation.cleanup);
  stateRows(p.db);
  const single = tryAcquireSingleFlight('session-index-run', p.state.dbPath, p.activation.owner)!;
  const backup = tryAcquireSingleFlight('backup', p.state.dbPath, p.activation.owner)!;
  p.activation.own(single.key, () => { single.release(); });
  p.activation.own(backup.key, () => { backup.release(); });
  const { provider, entered, gate } = gatedProvider();
  cleanups.push(() => gate.resolve());
  let settled = false;
  const work = p.activation.run('uncooperative-embedding', () => backfillStateEntryEmbeddings(p.db, provider, 1,
    { signal: p.activation.abort.signal, claim: p.host.claim }), [embeddingClaimLease(p.state.dbPath, 'state_entries')]);
  void work.then(() => { settled = true; });
  await entered.promise;
  const acquired: string[] = [];
  for (const kind of ['session-index-run', 'backup'] as const) {
    const unsubscribe = onSingleFlightRelease(kind, p.state.dbPath, () => {
      expect(settled).toBe(true);
      const next = tryAcquireSingleFlight(kind, p.state.dbPath, 'cp107-successor');
      expect(next).not.toBeNull();
      acquired.push(kind);
      // Unsubscribe first: release notification is deliberately synchronous/reentrant.
      unsubscribe(); next!.release();
    });
    cleanups.push(unsubscribe);
  }
  await p.activation.cleanup();
  expect(events.find(e => e.event === 'incomplete-drain')?.detail.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'uncooperative-embedding', leases: expect.arrayContaining([single.key, backup.key]) }),
  ]));
  expect(p.db.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
  expect(single.held && backup.held).toBe(true);
  expect(acquired).toHaveLength(0);
  expect(tryAcquireSingleFlight('backup', p.state.dbPath, 'cp107-successor')).toBeNull();
  expect(tryAcquireSingleFlight('session-index-run', p.state.dbPath, 'cp107-successor')).toBeNull();
  const successor = start(f);
  cleanups.push(successor.activation.cleanup);
  expect(status(successor.db, 'state_entries', 9101)).toBe('in_progress');
  expect(status(successor.db, 'state_entries', 9102)).toBe('pending');
  await successor.activation.cleanup();
  gate.resolve();
  expect(await work).toBe(0); // cancelled result is not published
  for (let i = 0; i < 50 && !p.activation.disposed; i++) await Bun.sleep(2);
  expect(acquired.sort()).toEqual(['backup', 'session-index-run']);
  expect(events.some(e => e.event === 'residual-complete')).toBe(true);
  expect(() => p.db.query('SELECT 1').get()).toThrow();
  const verify = openReadonly(p.state.dbPath);
  try { expect(status(verify, 'state_entries', 9101)).toBe('pending'); } finally { verify.close(); }
});

test('N3: all three reset statements exclude only the set for their own family (session holder synthetic until P7)', async () => {
  const f = fixture('cp107-reset-families');
  const p = start(f);
  cleanups.push(p.activation.cleanup);
  stateRows(p.db); fileRows(p.db);
  p.db.exec(`UPDATE state_entries SET embedding_status='in_progress'; UPDATE project_files SET embedding_status='in_progress';
    INSERT INTO session_message_embeddings (id,session_id,message_index,role,content_hash,embedding_status)
    VALUES (9101,'held',1,'user','h','in_progress'),(9102,'stranded',2,'user','s','in_progress')`);
  const releases = (['state_entries', 'project_files', 'session_message_embeddings'] as const)
    .map(table => p.host.claim!(p.state.dbPath, table, [9101]));
  cleanups.push(() => releases.forEach(release => release()));
  const successor = start(f); cleanups.push(successor.activation.cleanup);
  for (const table of ['state_entries', 'project_files', 'session_message_embeddings'] as const) {
    expect(status(successor.db, table, 9101)).toBe('in_progress');
    expect(status(successor.db, table, 9102)).toBe('pending');
  }
  // Synthetic session acquisition validates the reset seam only; real v2 session claims wait for P7.
  expect(settlementRegistry().liveClaims(p.state.dbPath, 'state_entries')).toEqual([9101]);
});

test('N3: claim identity separates DB/table; duplicate acquisitions release independently', () => {
  const registry = settlementRegistry();
  const f = fixture('cp107-claim-identity');
  const path = f.directory + '/.state/sams.db';
  const one = registry.claim('one', path, 'state_entries', [41]);
  const two = registry.claim('two', path, 'state_entries', [41]);
  try {
    expect(registry.liveClaims(path, 'project_files')).toEqual([]);
    expect(registry.liveClaims(path + '-other', 'state_entries')).toEqual([]);
    expect(registry.liveClaims(path, 'state_entries')).toEqual([41]);
    one(); expect(registry.liveClaims(path, 'state_entries')).toEqual([41]);
    two(); expect(registry.liveClaims(path, 'state_entries')).toEqual([]);
  } finally { one(); two(); }
});

test('N3 no host: original startup resets requeue all three stranded families', async () => {
  const f = fixture('cp107-v1-reset-default');
  const p = start(f); stateRows(p.db); fileRows(p.db);
  p.db.exec(`UPDATE state_entries SET embedding_status='in_progress'; UPDATE project_files SET embedding_status='in_progress';
    INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash,embedding_status)
    VALUES (9101,'stranded',1,'user','h','in_progress')`);
  await p.activation.cleanup();
  const v1 = initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null });
  try {
    for (const table of ['state_entries', 'project_files', 'session_message_embeddings'] as const)
      expect(status(v1.db!, table, 9101)).toBe('pending');
  } finally { await shutdownPlugin(v1); }
});

test('P1-T3: actual startup timer/backfill await; cancellation requeues only claims and publishes no vector [control: untracked-timer]', async () => {
  const f = fixture('cp107-startup-await');
  const { provider, entered, gate } = gatedProvider();
  const p = start(f, provider, () => {}, 100);
  cleanups.push(p.activation.cleanup); cleanups.push(() => gate.resolve());
  stateRows(p.db);
  p.db.exec('DELETE FROM state_entries WHERE id=9102');
  await entered.promise;
  expect(p.activation.operations.size).toBeGreaterThan(0);
  expect(status(p.db, 'state_entries', 9101)).toBe('in_progress');
  const cleanup = p.activation.cleanup();
  await Bun.sleep(10);
  expect(p.activation.disposed).toBe(false);
  expect(status(p.db, 'state_entries', 9101)).toBe('in_progress'); // kept until awaited embed settles
  gate.resolve();
  await cleanup;
  const verify = openReadonly(p.state.dbPath);
  try {
    expect(loadExtensions(verify).vecLoaded).toBe(true); // vec0 is loaded per connection, not per process
    expect(status(verify, 'state_entries', 9101)).toBe('pending');
    expect(verify.query('SELECT rowid FROM vec_state_entries WHERE rowid=9101').get()).toBeNull();
    expect(verify.query("SELECT count(*) AS n FROM state_entries WHERE embedding_status='in_progress'").get()).toEqual({ n: 0 });
  } finally { verify.close(); }
});
