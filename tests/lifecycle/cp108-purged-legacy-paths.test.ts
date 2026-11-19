/**
 * CP-stm-108 finalisation defect (2026-11-16): once a project's retained nomic families are purged,
 * the legacy tables vec_state_entries / vec_project_files / vec_session_messages no longer exist.
 * New and changed session messages, an unchanged re-index, a file change and state writes must then
 * neither throw nor touch the legacy tables, and the active 8B families must still receive the work.
 * Before the fix the session indexer's legacy delete and presence check threw "no such table:
 * vec_session_messages", which excluded the whole session from the index.
 */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_CATEGORY_SUFFIXES } from '../../src/constants.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { vectorFamily } from '../../src/embedding/vector-family.js';
import { storeVector, type VectorTable } from '../../src/embedding/vector-space.js';
import { processFile } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../src/files/source-state.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { auditVectorCurrency } from '../../src/lifecycle/vector-currency.js';
import { reconcileVectorConsumers, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { getStatus } from '../../src/read/status.js';
import { indexNormalizedSessionMessage } from '../../src/session/session-embeddings.js';
import { certifySession, directoryKey } from '../../src/session/session-directory.js';
import { GPU_ATTR, unit } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { ensureSessionFTS } from '../session/session-test-helpers.js';

const opened: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});

const LEGACY = ['vec_state_entries', 'vec_project_files', 'vec_session_messages'] as const;
const CONSUMERS = ['state', 'files', 'sessions'] as const;
const SESSION = 'ses_cp108_purged';
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const has8b = (db: Database, consumer: typeof CONSUMERS[number], id: number) =>
  !!db.query(`SELECT rowid FROM ${set8b(consumer).lead} WHERE rowid=?`).get(id);
const fts = (db: Database, id: number) =>
  db.query<{ content: string }, [number]>('SELECT content FROM session_content_fts WHERE rowid=?').get(id)?.content ?? null;
const env = (retired: string[]): SpaceSwitchEnvironment => ({ backstopFederation: { kind: 'none' },
  selection: { gpuSpace: Q.spaceId, retiredSpaces: retired }, mode: 'gpu', canServe: () => true, vecLoaded: true });
/** A nomic vector in a legacy table, as the nomic drains left it before finalisation (declares the table's space). */
function storeNomic(db: Database, table: VectorTable, rowid: number, sourceText: string): void {
  expect(storeVector(db, { table, rowid, sourceText, vector: unit(), attribution: GPU_ATTR, path: 'batch', mode: 'gpu',
    dimensions: 768, modelId: 'nomic-ai/nomic-embed-text-v1.5' }).stored).toBe(true);
}
function index(db: Database, messageIndex: number, fullText: string) {
  return indexNormalizedSessionMessage({ samsDb: db, sessionId: SESSION, messageIndex, role: 'user', fullText,
    embeddingProvider: fake8b(), vecAvailable: true, mode: 'replace-if-changed' });
}

/** A project whose state, files and sessions consumers are active in the 8B with nomic retained, both current. */
async function switchedProject() {
  const db = migratedDb(); opened.push(db);
  ensureSessionFTS(db);
  const root = createIsolatedTestDir('cp108-purged-'); dirs.push(root);
  const project = join(root, 'project');
  // Sources: one state entry, one file chunk (a READY CP-111 source), one session message.
  const entry = addEntry(db, 'state entry written before finalisation');
  const scope = new FileScope({ file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS, file_index_code_extensions: [] });
  const producer = attachFileProducer(db, scope, { startup: true });
  writeFileSync(join(root, 'notes.md'), 'file text before finalisation');
  const file = () => processFile(db, root, 'notes.md', DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null,
    { scope, producer });
  expect(file().outcome).toBe('indexed');
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  expect(publishFileSourceReady(db, producer)).toBe(true);
  certifySession(db, SESSION, directoryKey(project)!, directoryKey(join(root, 'v1.db'))!);
  const [message] = index(db, 0, 'session message before finalisation').rowIds;
  db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(message!);
  // Switched: the 8B active, nomic retained and current (one nomic vector per legacy table).
  for (const consumer of CONSUMERS) arrange(db, consumer, 'active');
  storeNomic(db, 'vec_state_entries', entry, 'state entry written before finalisation');
  const chunk = db.query<{ id: number; chunk_content: string }, []>('SELECT id, chunk_content FROM project_files').get()!;
  storeNomic(db, 'vec_project_files', chunk.id, chunk.chunk_content);
  storeNomic(db, 'vec_session_messages', message!, fts(db, message!)!);
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect([has8b(db, 'state', entry), has8b(db, 'files', chunk.id), has8b(db, 'sessions', message!)]).toEqual([true, true, true]);
  const nomicId = db.query<{ space_id: string }, []>("SELECT space_id FROM vector_table_spaces WHERE vec_table='vec_session_messages'")
    .get()!.space_id;
  /** Finalisation: nomic's space retired; each retained nomic family is purged at the next reconcile. */
  const purge = () => {
    reconcileVectorConsumers(db, env([nomicId]));
    for (const consumer of CONSUMERS) expect(readVectorConsumer(db, consumer)).toMatchObject({ active_table: set8b(consumer).lead, retained_table: null });
    for (const table of LEGACY) expect(tableExists(db, table)).toBe(false);
  };
  return { db, root, provider, entry, chunk, message: message!, file, nomicId, purge };
}
async function purgedProject() {
  const project = await switchedProject();
  project.purge();
  return project;
}

test('after the nomic purge: new, changed and unchanged session messages index without touching the dropped legacy table', async () => {
  const { db, provider, message, nomicId } = await purgedProject();
  // Unchanged re-index of an embedded message: consistent, no replacement, so the 8B vector is not churned.
  const same = index(db, 0, 'session message before finalisation');
  expect(same).toMatchObject({ changed: false, rowIds: [message] });
  expect(has8b(db, 'sessions', message)).toBe(true);
  // A new message: FTS row written, row pending for the active family's drain.
  const fresh = index(db, 1, 'a new message written after the purge');
  expect(fresh.changed).toBe(true);
  expect(fts(db, fresh.rowIds[0]!)).toBe('a new message written after the purge');
  // A changed message: replaced; the old row's 8B vector goes with it.
  const changed = index(db, 0, 'the first message, edited after the purge');
  expect(changed.changed).toBe(true);
  expect(fts(db, changed.rowIds[0]!)).toBe('the first message, edited after the purge');
  // The active family receives both, through its ordinary drain.
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect(has8b(db, 'sessions', fresh.rowIds[0]!)).toBe(true);
  expect(has8b(db, 'sessions', changed.rowIds[0]!)).toBe(true);
  // Nothing re-created the legacy table, and the reconcile stays quiet.
  reconcileVectorConsumers(db, env([nomicId]));
  expect(tableExists(db, 'vec_session_messages')).toBe(false);
});

test('after the nomic purge: a file change and state writes reach the active 8B families', async () => {
  const { db, root, provider, entry, chunk, file } = await purgedProject();
  writeFileSync(join(root, 'notes.md'), 'file text changed after the purge');
  expect(file().outcome).toBe('indexed');
  const changedChunk = db.query<{ id: number; chunk_content: string }, []>('SELECT id, chunk_content FROM project_files').get()!;
  expect(changedChunk.chunk_content).toContain('changed after the purge');
  const written = addEntry(db, 'state entry written after the purge');
  db.query('UPDATE state_entries SET content=? WHERE id=?').run('state entry edited after the purge', entry);
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect(has8b(db, 'files', changedChunk.id)).toBe(true);
  if (changedChunk.id !== chunk.id) expect(has8b(db, 'files', chunk.id)).toBe(false);
  expect(has8b(db, 'state', written)).toBe(true);
  expect(has8b(db, 'state', entry)).toBe(true);
  for (const table of LEGACY) expect(tableExists(db, table)).toBe(false);
});

test('after the nomic purge: the currency audit finds nothing in a dropped legacy table and leaves the active families alone', async () => {
  const { db, message } = await purgedProject();
  const provenance = () => db.query<{ n: number }, [string, number]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=? AND vec_rowid=?')
    .get(set8b('sessions').lead, message)!.n;
  expect(provenance()).toBe(1);
  // The old nomic status column still reads 'complete'; with the table gone that is not a missing-provenance finding.
  for (const table of LEGACY) {
    expect(await auditVectorCurrency(db, table, { yield: async () => {} }))
      .toMatchObject({ findings: 0, missingProvenance: 0, queuedMissingProvenance: 0, interrupted: false });
  }
  expect(provenance()).toBe(1);
  expect(has8b(db, 'sessions', message)).toBe(true);
  expect(db.query('SELECT embedding_status FROM session_message_embeddings WHERE id=?').get(message)).toEqual({ embedding_status: 'complete' });
});

test('session status names the retained nomic counts, then labels pending legacy rows despite current 8B vectors', async () => {
  const { db, root, provider, purge } = await switchedProject();
  const status = async () => {
    const project = (await getStatus({ readDb: db, federationDb: null, projectPath: root, embeddingProvider: null }, {})).projects[0];
    if (!project || !('session_index' in project)) throw new Error('Expected a project status report');
    return project.session_index;
  };
  expect((await status()).embedding_status_of).toContain('kept for rollback');
  purge();
  const [id] = index(db, 1, '8B-only session chunk after finalisation').rowIds;
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect(has8b(db, 'sessions', id!)).toBe(true);
  expect(await status()).toMatchObject({ by_embedding_status: { complete: 1, pending: 1 },
    embedding_status_of: expect.stringContaining('no longer maintained') });
});

test('currency audits omit only the empty per-space lead scan and still complete or retain the checking flag', async () => {
  const { db, entry, chunk, message } = await switchedProject();
  for (const [consumer, id] of [['state', entry], ['files', chunk.id], ['sessions', message]] as const) {
    const { lead: table } = set8b(consumer);
    const { sourceRowidsSql, invalidation } = vectorFamily(table)!;
    const key = `vector_checking:${table}`;
    const flag = () => db.query('SELECT value FROM project_meta WHERE key=?').get(key);
    const provenance = () => db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id);
    db.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run(key, 'true');
    const before = provenance();
    expect(before).not.toBeNull();
    // Real nonempty source; the retired same-statement join cannot find a complete row without provenance.
    expect(db.query(`SELECT MAX(rowid) AS id FROM (${sourceRowidsSql})`).get()).toEqual({ id });
    const oldPage = db.query(`SELECT s.rowid FROM (${sourceRowidsSql}) s LEFT JOIN vector_provenance p
      ON p.vec_table=? AND p.vec_rowid=s.rowid WHERE s.rowid>? AND s.rowid<=? AND s.status='complete' AND p.pid IS NULL
      ORDER BY s.rowid LIMIT ?`);
    expect(oldPage.all(table, 0, id, 128)).toEqual([]);
    db.exec('SAVEPOINT no_provenance');
    try {
      db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(table, id);
      expect(provenance()).toBeNull();
      expect(oldPage.all(table, 0, id, 128)).toEqual([]);
    } finally { db.exec('ROLLBACK TO no_provenance; RELEASE no_provenance'); }
    const traced = new Proxy(db, { get(target, prop) {
      if (prop === 'query') return (sql: string) => {
        expect(sql).not.toContain(sourceRowidsSql);
        return target.query(sql);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = { assessed: 1, findings: 0, quarantined: 0, missingProvenance: 0, queuedMissingProvenance: 0, interrupted: false };
    expect(await auditVectorCurrency(traced, table, { repair: false })).toEqual(result);
    expect(flag()).toEqual({ value: 'true' });
    const abort = new AbortController();
    expect(await auditVectorCurrency(traced, table, { signal: abort.signal, yield: async () => { abort.abort(); } }))
      .toEqual({ ...result, interrupted: true });
    expect(flag()).toEqual({ value: 'true' });
    const trigger = invalidation[0]!;
    db.exec(`DROP TRIGGER ${trigger.name}`);
    expect(await auditVectorCurrency(traced, table)).toEqual(result);
    expect(flag()).toEqual({ value: 'true' });
    db.exec(trigger.sql);
    expect(await auditVectorCurrency(traced, table)).toEqual(result);
    expect(flag()).toBeNull();
    expect(provenance()).toEqual(before);
    expect(has8b(db, consumer, id)).toBe(true);
  }
});

test('a purge during the currency audit (between slices) does not requeue rows or withdraw active provenance', async () => {
  const { db, message, purge } = await switchedProject();
  const provenance = () => db.query<{ n: number }, [string, number]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=? AND vec_rowid=?')
    .get(set8b('sessions').lead, message)!.n;
  // The audit passes its up-front check while the table exists; finalisation purges it at the audit's first yield.
  let purged = false;
  const result = await auditVectorCurrency(db, 'vec_session_messages', { sliceSize: 1, yield: async () => { if (!purged) { purged = true; purge(); } } });
  expect(purged).toBe(true);
  expect(result).toMatchObject({ missingProvenance: 0, queuedMissingProvenance: 0 });
  expect(provenance()).toBe(1);
  expect(db.query('SELECT embedding_status FROM session_message_embeddings WHERE id=?').get(message)).toEqual({ embedding_status: 'complete' });
});