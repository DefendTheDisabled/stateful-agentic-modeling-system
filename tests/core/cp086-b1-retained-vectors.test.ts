/**
 * CP-stm-086 B1 (CP v0.8.1 section 8.1; GPT review R1) — a backup made while sqlite-vec was
 * unavailable keeps the vector tables. Re-created metadata ids would point at those old vectors:
 * the session search served an old vector as a hit on new text, and the file path has no fresh-id
 * vector clearing at all. B1 drops and re-creates a rebuilt index's vector table, or defers the
 * index when sqlite-vec is not loaded. GPT's probes (review Appendices A/B), as tests.
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B1).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, loadExtensions } from '../../src/core/database.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema, ensureIndexTables } from '../../src/core/schema.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { indexSessionPart } from '../../src/session/session-embeddings.js';
import { sessionSearch } from '../../src/session/session-access.js';
import { processFile, backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from '../../src/files/indexer.js';
import { searchFileProject } from '../../src/files/search.js';
import { createOpenCodeTestDb, PROJECT_IDS, testOwnership } from '../session/session-test-helpers.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { TEST_VECTOR_ATTRIBUTION, TEST_VECTOR_SPACE, attestTestVectors, gpuAttributedBatch, provenanceCount } from '../fixtures/cp106-vectors.js';

const VEC_AVAILABLE = (() => {
  const probe = new Database(':memory:');
  const loaded = loadExtensions(probe).vecLoaded;
  probe.close();
  return loaded;
})();

const E0 = new Float32Array(768); E0[0] = 1; // the old occupant's vector, and the old-topic query
const E1 = new Float32Array(768); E1[1] = 1; // what the provider returns for new text
// CP-stm-106 G1 (§2.4.3, §2.4.4): every vector this provider produces, and its question vector, carry the
// synthetic test space, so stores are admitted and the meaning arm runs; the vectors are unchanged.
const provider = {
  dimensions: 768, modelId: EMBEDDING_MODEL_ID, embeddingMode: 'gpu',
  embedQuery: async () => E0,
  embedDocument: async () => E1,
  embedDocumentBatch: async (texts: string[]) => texts.map(() => E1),
  embedQueryAttributed: async () => ({ vector: E0, binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION }),
  embedDocumentAttributed: async () => ({ vector: E1, binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION }),
  embedDocumentBatchAttributed: async (texts: string[]) => gpuAttributedBatch(texts.map(() => E1)),
} as unknown as EmbeddingProvider;
const NEW_SESSION_TEXT = 'CURRENT_SESSION_TEXT_WITHOUT_OLD_TOPIC';
const NEW_FILE_TEXT = 'CURRENT_FILE_TEXT_WITHOUT_OLD_TOPIC';
const FIVE = ['session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files', 'project_files_fts'];

let root: string;
const open: Database[] = [];
function track<T extends Database>(db: T): T { open.push(db); return db; }

function tables(db: Database): Set<string> {
  return new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
}
function count(db: Database, sql: string): number {
  return db.query<{ c: number }, []>(sql).get()!.c;
}

/** A working project with an indexed old session message and an old file chunk, each with a vector at id 1. */
function sourceProject(): { db: Database; projectRoot: string } {
  const projectRoot = join(root, 'source');
  mkdirSync(join(projectRoot, '.state'), { recursive: true });
  const db = track(openDatabase(join(projectRoot, '.state', 'sams.db')));
  expect(loadExtensions(db).vecLoaded).toBe(true);
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  applyVecSchema(db);
  db.prepare("INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status) VALUES (1, 'ses_old', 0, 0, 'user', 'h-old', 'OLD_TOPIC_TEXT', 'complete')").run();
  db.prepare("INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (1, 'ses_old', 0, 0, 'OLD_TOPIC_TEXT')").run();
  db.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (1, ?)').run(E0);
  db.exec("INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1, 'old.txt', 'old', 0, 14)");
  db.exec("INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (1, 1, 'old', 'old', 0, 'OLD_TOPIC_TEXT', 'complete')");
  db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (1, ?)').run(E0);
  // CP-stm-106 G1: the old vectors were produced by a working build, so they carry provenance (§2.4.2).
  attestTestVectors(db, 'vec_session_messages', [1]);
  attestTestVectors(db, 'vec_project_files', [1]);
  return { db, projectRoot };
}

/** The real backup code with `vecAvailable = false`: its copy keeps the vector tables. */
async function backupKeepingVectors(): Promise<string> {
  const { db, projectRoot } = sourceProject();
  const backup = await performBackup(db, 1, { ...getDefaultBackupConfig(), backupPath: join(root, 'backups'), brotliMaxSize: 0 }, projectRoot, false, true);
  expect(backup).not.toBeNull();
  expect(backup!.path.endsWith('.db')).toBe(true); // stored uncompressed (brotliMaxSize 0)
  return backup!.path;
}

function restoredCopy(backupPath: string, name: string): string {
  const path = join(root, `${name}.db`);
  copyFileSync(backupPath, path);
  return path;
}

/** OpenCode's database with one new user message in project MAIN. */
function openCode(): Database {
  const oc = track(createOpenCodeTestDb());
  oc.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/fixture');
  oc.prepare("INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES ('ses_new', ?, NULL, 'new', 1000, 1000)").run(PROJECT_IDS.MAIN);
  oc.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_new', 'ses_new', 1000, 1000, ?)").run(JSON.stringify({ role: 'user' }));
  oc.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('prt_new', 'msg_new', 'ses_new', 1000, 1000, ?)").run(JSON.stringify({ type: 'text', text: NEW_SESSION_TEXT }));
  return oc;
}

/**
 * After recovery: index new text at the reallocated ids, then ask the old vector's question. The session
 * write runs WITHOUT sqlite-vec (`vecAvailable: false`): a window lacking the extension skips D1's
 * fresh-id vector delete, so only B1's replaced vector table protects it (GPT R1's session case).
 */
async function indexNewAndQueryOld(db: Database): Promise<{ sessionHits: number; fileHits: number; fileId: number }> {
  const oc = openCode();
  expect(await indexSessionPart({ ownership: testOwnership(), 
    samsDb: db, sessionDb: oc, embeddingProvider: null, vecAvailable: false,
    part: { id: 'prt_new', sessionID: 'ses_new', messageID: 'msg_new', type: 'text', text: NEW_SESSION_TEXT } as Parameters<typeof indexSessionPart>[0]['part'],
  })).toBe(1);
  const fileDir = join(root, 'files');
  mkdirSync(fileDir, { recursive: true });
  writeFileSync(join(fileDir, 'new.txt'), `${NEW_FILE_TEXT}\n`);
  processFile(db, fileDir, 'new.txt', {}, {}, [], null);
  const fileId = db.query<{ id: number }, []>('SELECT id FROM project_files').get()!.id;
  const sessionHits = (await sessionSearch(oc, db, provider, { query: 'qzx_OLD_VECTOR_TOPIC', limit: 1 })).length;
  const fileHits = searchFileProject(db, { query: 'qzx_OLD_VECTOR_TOPIC', max_results: 1 } as Parameters<typeof searchFileProject>[1], 'fixture', E0,
    undefined, { querySpace: TEST_VECTOR_SPACE }).results.length;
  return { sessionHits, fileHits, fileId };
}

/** Raw vec0 hits for the old question, bypassing every reader (CP-stm-106 G1: the physical residue). */
function physicalOldHits(db: Database): { session: number; file: number } {
  return {
    session: db.query<{ rowid: number }, [Float32Array]>('SELECT rowid FROM vec_session_messages WHERE content_embedding MATCH ? AND k = 1 AND distance < 0.5').all(E0).length,
    file: db.query<{ rowid: number }, [Float32Array]>('SELECT rowid FROM vec_project_files WHERE chunk_embedding MATCH ? AND k = 1 AND distance < 0.5').all(E0).length,
  };
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cp086-b1-vec-')); });
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* the supervisor removes the run root */ }
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 B1 — retained vectors from a real backup', () => {
  test('performBackup with vecAvailable=false keeps the vector tables and drops the five', async () => {
    const copy = track(new Database(await backupKeepingVectors(), { readonly: true }));
    const names = tables(copy);
    for (const table of ['vec_session_messages', 'vec_project_files', 'vec_state_entries']) expect(names.has(table)).toBe(true);
    for (const table of FIVE) expect(names.has(table)).toBe(false);
  });

  test('recovery with sqlite-vec: the vector tables are replaced, and the old vector answers nothing for new text', async () => {
    const db = track(openDatabase(restoredCopy(await backupKeepingVectors(), 'restored')));
    expect(loadExtensions(db).vecLoaded).toBe(true);
    const ensured = ensureIndexTables(db, { vecLoaded: true });
    expect(ensured.outcome).toBe('recreated');
    expect([...ensured.vectorTablesRecreated].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
    // CP-stm-106 G1 (§2.4.5): the replaced tables' provenance goes with their vectors.
    expect(provenanceCount(db, 'vec_session_messages')).toBe(0);
    expect(provenanceCount(db, 'vec_project_files')).toBe(0);
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    applyVecSchema(db);

    const { sessionHits, fileHits, fileId } = await indexNewAndQueryOld(db);
    expect(physicalOldHits(db)).toEqual({ session: 0, file: 0 });
    expect(sessionHits).toBe(0);
    expect(fileHits).toBe(0);
    // The file path then completes normally: no orphan, and the backfill writes the new vector.
    expect(cleanupFileEmbeddingOrphans(db)).toBe(0);
    expect(await backfillFileEmbeddings(db, provider, 1)).toBe(1);
    expect(db.query<{ s: string }, [number]>('SELECT embedding_status AS s FROM project_files WHERE id = ?').get(fileId)!.s).toBe('complete');
    expect(provenanceCount(db, 'vec_project_files', fileId)).toBe(1);
    const distance = db.query<{ d: number }, [Float32Array]>('SELECT distance AS d FROM vec_project_files WHERE chunk_embedding MATCH ? AND k = 1').get(E0)!.d;
    expect(distance).toBeGreaterThan(1); // the stored vector is the new text's (E1), not the old (E0)
  });

  test('recovery without sqlite-vec defers both indexes; a later window with it completes the same result', async () => {
    const path = restoredCopy(await backupKeepingVectors(), 'restored');
    const plain = track(new Database(path)); // genuinely no sqlite-vec
    expect(() => plain.query('SELECT vec_version()').get()).toThrow();
    const deferred = ensureIndexTables(plain, { vecLoaded: false });
    expect(deferred.outcome).toBe('deferred');
    expect([...deferred.deferred].sort()).toEqual([...FIVE].sort());
    for (const table of FIVE) expect(tables(plain).has(table)).toBe(false);
    plain.close();

    const db = track(openDatabase(path));
    expect(loadExtensions(db).vecLoaded).toBe(true);
    const capable = ensureIndexTables(db, { vecLoaded: true });
    expect(capable.outcome).toBe('recreated');
    expect([...capable.vectorTablesRecreated].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    applyVecSchema(db);
    const { sessionHits, fileHits } = await indexNewAndQueryOld(db);
    expect(sessionHits).toBe(0);
    expect(fileHits).toBe(0);
    expect(await backfillFileEmbeddings(db, provider, 1)).toBe(1);
  });

  test('control: re-creating the tables but keeping the old vectors leaves them at the new rows\' ids; CP-106 eligibility keeps them out of answers while those rows are pending', async () => {
    // What B1 must not do (GPT R1): the same recovery with the vector tables left in place.
    // CP-stm-106 G1: before CP-106 these old vectors were served as hits on the new text. CP-106's
    // eligibility (§2.4.4: provenance in the query space AND a current complete source row) now withholds
    // them, so the hazard is asserted physically (raw vec0) and the readers' zero is the second layer.
    const db = track(openDatabase(restoredCopy(await backupKeepingVectors(), 'control')));
    expect(loadExtensions(db).vecLoaded).toBe(true);
    const fresh = track(new Database(':memory:'));
    const { applySchema } = await import('../../src/core/schema.js');
    applySchema(fresh);
    for (const sql of fresh.query<{ sql: string }, []>(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL
        AND (tbl_name IN ('session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files', 'project_files_fts'))
        AND name NOT LIKE '%fts_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`).all().map(r => r.sql)) {
      db.exec(sql);
    }
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    const { sessionHits, fileHits } = await indexNewAndQueryOld(db);
    // The old vectors sit at the ids the new text now occupies. The session write cleared its occupant's
    // provenance even without sqlite-vec (an ordinary table, CP-063 13.1a / CP-106); the file chunk's old
    // provenance stays, and only the pending status of the new chunk keeps it out of the reader.
    expect(physicalOldHits(db)).toEqual({ session: 1, file: 1 });
    expect({ session: provenanceCount(db, 'vec_session_messages', 1), file: provenanceCount(db, 'vec_project_files', 1) }).toEqual({ session: 0, file: 1 });
    expect(sessionHits).toBe(0);
    expect(fileHits).toBe(0);
  });
});
