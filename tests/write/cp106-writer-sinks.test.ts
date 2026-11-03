/** G-STORE/G-TRIG/G-WORD writer discriminants. Controls use identical CP106 schemas. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { GPU_ATTR, CPU_ATTR, WriterProvider, writerDb, seedState, seedFile, seedReadyFile, seedReadyFiles, seedSession,
  status, provenance, rawVector, plant, refuseProvenance, unit } from '../fixtures/cp106-writer-fixture.js';
import { storeVector, getEligibleVector, inputFingerprint, spaceFromAttribution, VECTOR_REASON_PHRASES, type VectorTable } from '../../src/embedding/vector-space.js';
import { createSliceController } from '../../src/session/background-slice.js';
import { resetEmbeddingHealthForTests, enterUnavailable } from '../../src/core/embedding-health.js';
import { flushQueryEmbeddingMisses } from '../../src/core/embedding-operational-log.js';
import { createOpenCodeTestDb, testOwnership, PROJECT_DIRS } from '../session/session-test-helpers.js';

// The control launcher changes only the five production-writer modules, not schema,
// vector-space, provider helpers, fixture setup, assertions or the dependency tree.
const sourceRoot = (globalThis as { __cp106WriterControlRoot?: string }).__cp106WriterControlRoot ?? resolve(import.meta.dir, '../../src');
const writerImport = (name: string) => import(pathToFileURL(resolve(sourceRoot, name)).href);
const { writeEntry, updateEntry, supersedeEntry, mergeEntries } = await writerImport('write/tools.ts');
const { backfillStateEntryEmbeddings } = await writerImport('lifecycle/state-entry-backfill.ts');
const { backfillFileEmbeddings } = await writerImport('files/indexer.ts');
const { embedPendingChunks, processSessionBatch, insertFtsRow } = await writerImport('session/session-embeddings.ts');
const { checkAUDN } = await writerImport('write/audn.ts');

const opened: Database[] = [];
const fresh = () => { const db = writerDb(); opened.push(db); return db; };
afterEach(() => {
  flushQueryEmbeddingMisses(); resetEmbeddingHealthForTests();
  for (const db of opened.splice(0)) db.close();
});

type ScalarSink = 'create' | 'update' | 'supersede' | 'merge';
async function scalar(sink: ScalarSink, db: Database, provider: WriterProvider) {
  let output: any;
  if (sink === 'create') output = await writeEntry(db, { type: 'observation', content: 'new scalar content', skip_audn: true }, provider);
  else if (sink === 'update') {
    const source = seedState(db);
    output = await updateEntry(db, { entry_id: source.entryId, version: 1, content: 'new scalar content' }, provider);
  } else if (sink === 'supersede') {
    const source = seedState(db);
    output = await supersedeEntry(db, { entry_id: source.entryId, new_content: 'new scalar content', reason: 'test' }, provider);
  } else {
    const a = seedState(db, 'source alpha'), b = seedState(db, 'source beta');
    output = await mergeEntries(db, { source_entry_ids: [a.entryId, b.entryId], content: 'new scalar content' }, provider);
  }
  const row = db.query<{ id: number; entry_id: string }, [string]>(
    'SELECT id,entry_id FROM state_entries WHERE entry_id=?',
  ).get(output.new_entry_id ?? output.entry_id)!;
  return { id: row.id, output };
}
const drainSinks = [
  { name: 'state drain', table: 'vec_state_entries' as const, seed: (db: Database, text: string) => seedState(db, text).id,
    run: (db: Database, p: WriterProvider) => backfillStateEntryEmbeddings(db, p, 16) },
  // CP-stm-111: the file drain claims only chunks of a READY source; a SQL-seeded row is never claimed.
  { name: 'file drain', table: 'vec_project_files' as const, seed: seedReadyFile,
    run: (db: Database, p: WriterProvider) => backfillFileEmbeddings(db, p, 16) },
  { name: 'shared session sink', table: 'vec_session_messages' as const, seed: seedSession,
    run: (db: Database, p: WriterProvider) => embedPendingChunks(db, p, 16) },
];

describe('G-STORE: four scalar physical sinks', () => {
  for (const sink of ['create', 'update', 'supersede', 'merge'] as const) {
    test(`${sink}: GPU succeeds with provenance last, GPU rejects CPU, explicit CPU-only succeeds`, async () => {
      for (const variant of ['gpu', 'wrong-device', 'cpu_only'] as const) {
        const db = fresh(), p = new WriterProvider();
        if (variant !== 'gpu') p.attribution = CPU_ATTR;
        if (variant === 'cpu_only') p.embeddingMode = 'cpu_only';
        const { id, output } = await scalar(sink, db, p);
        const rejected = variant === 'wrong-device';
        expect(status(db, 'vec_state_entries', id)).toBe(rejected ? 'pending' : 'complete');
        expect(provenance(db, 'vec_state_entries', id)?.basis ?? null).toBe(rejected ? null : 'produced');
        expect(rawVector(db, 'vec_state_entries', id) !== null).toBe(!rejected);
        expect(output.embedding?.status).toBe(rejected ? 'pending' : undefined);
        expect(db.query<{ n: number }, [number]>('SELECT count(*) AS n FROM state_history WHERE state_entry_id=?').get(id)!.n).toBeGreaterThan(0);
        expect(db.query('SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?').all('scalar').length).toBeGreaterThan(0);
        if (!rejected) expect(provenance(db, 'vec_state_entries', id)?.input_sha256).toBe(inputFingerprint('new scalar content'));
        expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
      }
    });
    test(`${sink}: provenance failure after vec0 INSERT rolls vector/status back but commits content/history/FTS`, async () => {
      const db = fresh(), p = new WriterProvider();
      refuseProvenance(db, 'vec_state_entries');
      const { id, output } = await scalar(sink, db, p);
      expect(status(db, 'vec_state_entries', id)).toBe('pending');
      expect(rawVector(db, 'vec_state_entries', id)).toBeNull();
      expect(provenance(db, 'vec_state_entries', id)).toBeNull();
      expect(output.embedding?.reason).toBe('vector_write_failed');
      expect(db.query<{ content: string }, [number]>('SELECT content FROM state_entries WHERE id=?').get(id)?.content).toBe('new scalar content');
      expect(db.query('SELECT id FROM state_history WHERE state_entry_id=?').all(id).length).toBeGreaterThan(0);
      expect(db.query('SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?').all('scalar').length).toBeGreaterThan(0);
    });
    test(`${sink}: NaN, bad norm and missing attributed metadata leave pending, not false complete`, async () => {
      for (const invalid of ['nan', 'norm', 'unknown'] as const) {
        const db = fresh(), p = new WriterProvider();
        if (invalid === 'nan') { p.vector = unit(); p.vector[7] = Number.NaN; }
        if (invalid === 'norm') p.vector = new Float32Array(768).fill(1);
        if (invalid === 'unknown') p.attribution = null;
        const { id, output } = await scalar(sink, db, p);
        expect(status(db, 'vec_state_entries', id)).toBe('pending');
        expect(rawVector(db, 'vec_state_entries', id)).toBeNull();
        expect(provenance(db, 'vec_state_entries', id)).toBeNull();
        expect(output.embedding?.status).toBe('pending');
      }
    });
  }
});

test('scalar first stores respect a legacy label and distinguish changed model files in write notes', async () => {
  for (const sink of ['create', 'update', 'supersede', 'merge'] as const) {
    for (const foreign of ['legacy-gpu', 'legacy-cpu', 'changed-files'] as const) {
      const db = fresh(), p = new WriterProvider();
      if (foreign !== 'changed-files') {
        const label = foreign === 'legacy-gpu' ? 'nomic-embed-text-v1.5/fp16/tp1' : 'nomic-embed-text-v1.5/q8/tp1';
        db.query("UPDATE vector_table_spaces SET legacy_label=? WHERE vec_table='vec_state_entries'").run(label);
        if (foreign === 'legacy-gpu') { p.embeddingMode = 'cpu_only'; p.attribution = CPU_ATTR; }
      } else {
        const source = seedState(db, 'already produced'); plant(db, 'vec_state_entries', source.id, 'already produced');
        p.attribution = { ...GPU_ATTR, modelArtifactManifest: '3'.repeat(64) };
      }
      const { id, output } = await scalar(sink, db, p);
      expect(status(db, 'vec_state_entries', id)).toBe('pending');
      expect(rawVector(db, 'vec_state_entries', id)).toBeNull();
      expect(provenance(db, 'vec_state_entries', id)).toBeNull();
      expect(output.embedding?.reason).toBe(foreign === 'changed-files' ? 'model_files_differ' : 'space_mismatch');
      expect(output.embedding?.note).toContain("the vector waits until this project's vectors can be re-made in this computer's space");
      // CP-stm-108 C18: the reason's phrase (its single home), without the old "not provided by this build" ending.
      expect(output.embedding?.note).toContain(VECTOR_REASON_PHRASES[foreign === 'changed-files' ? 'model_files_differ' : 'space_mismatch']);
      expect(output.embedding?.note).not.toContain('not provided by this build');
    }
  }
});

describe('G-STORE: all three batch sinks', () => {
  for (const sink of drainSinks) {
    test(`${sink.name}: GPU store, confusable CPU reject, explicit CPU-only store`, async () => {
      for (const variant of ['gpu', 'wrong-device', 'cpu_only'] as const) {
        const db = fresh(), p = new WriterProvider(), id = sink.seed(db, 'batch source');
        if (variant !== 'gpu') p.attribution = CPU_ATTR;
        if (variant === 'cpu_only') p.embeddingMode = 'cpu_only';
        expect(await sink.run(db, p)).toBe(variant === 'wrong-device' ? 0 : 1);
        expect(status(db, sink.table, id)).toBe(variant === 'wrong-device' ? 'pending' : 'complete');
        expect(provenance(db, sink.table, id)?.embedding_path ?? null).toBe(variant === 'wrong-device' ? null : 'batch');
        expect(rawVector(db, sink.table, id) !== null).toBe(variant !== 'wrong-device');
      }
    });
    test(`${sink.name}: malformed and metadata-less vectors do not increment success counters`, async () => {
      for (const variant of ['nan', 'norm', 'unknown'] as const) {
        const db = fresh(), id = sink.seed(db, 'invalid batch source'), p = new WriterProvider();
        if (variant === 'nan') { p.vector = unit(); p.vector[3] = Number.NaN; }
        if (variant === 'norm') p.vector = new Float32Array(768).fill(1);
        if (variant === 'unknown') p.attribution = null;
        expect(await sink.run(db, p)).toBe(0);
        expect(status(db, sink.table, id)).toBe('pending');
        expect(provenance(db, sink.table, id)).toBeNull();
      }
    });
    test(`${sink.name}: a post-INSERT refusal rolls back only that vector and preserves a successful sibling`, async () => {
      const db = fresh(), p = new WriterProvider();
      // CP-stm-111: both file chunks come from one READY source; a SQL-written sibling would withhold its readiness.
      const [bad, good] = sink.table === 'vec_project_files' ? seedReadyFiles(db, ['bad row', 'good row'])
        : [sink.seed(db, 'bad row'), sink.table === 'vec_session_messages' ? seedSession(db, 'good row', 1) : seedState(db, 'good row').id];
      refuseProvenance(db, sink.table, bad);
      expect(await sink.run(db, p)).toBe(1);
      expect(status(db, sink.table, bad)).toBe('pending');
      expect(rawVector(db, sink.table, bad)).toBeNull();
      expect(provenance(db, sink.table, bad)).toBeNull();
      expect(status(db, sink.table, good)).toBe('complete');
      expect(provenance(db, sink.table, good)?.basis).toBe('produced');
    });
    test(`${sink.name}: a static space mismatch skips inference and the claim`, async () => {
      const db = fresh(), id = sink.seed(db, 'one'), p = new WriterProvider();
      plant(db, sink.table, id, 'one');
      db.query(`UPDATE ${sink.table === 'vec_state_entries' ? 'state_entries' : sink.table === 'vec_project_files' ? 'project_files' : 'session_message_embeddings'}
        SET embedding_status='pending' WHERE id=?`).run(id);
      p.embeddingMode = 'cpu_only'; p.attribution = CPU_ATTR;
      expect(await sink.run(db, p)).toBe(0);
      expect(p.batchCalls).toHaveLength(0);
      expect(status(db, sink.table, id)).toBe('pending');
    });
  }
});

test('update refusal makes the old physical vector ineligible and commits the version and FTS change', async () => {
  const db = fresh(), source = seedState(db, 'first old text');
  plant(db, 'vec_state_entries', source.id, 'first old text');
  const p = new WriterProvider(); p.attribution = CPU_ATTR;
  const output = await updateEntry(db, { entry_id: source.entryId, version: 1, content: 'changedword text' }, p);
  expect(output.version).toBe(2);
  expect(output.embedding?.reason).toBe('binding_not_admitted');
  expect(status(db, 'vec_state_entries', source.id)).toBe('pending');
  expect(getEligibleVector(db, 'vec_state_entries', source.id)).toBeNull();
  expect(db.query('SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?').all('changedword').length).toBe(1);
});

test('AUDN keeps document-vector thresholds, hash first, exceptions, and eligibility/words-only disclosure', async () => {
  {
    const negDb = fresh(), source = seedState(negDb, 'zebras gallop silently');
    plant(negDb, 'vec_state_entries', source.id, 'zebras gallop silently');
    const negative = new WriterProvider(); negative.vector = unit(); negative.vector[0] = -1;
    const result = await writeEntry(negDb, { type: 'observation', content: 'zebras gallop silently today', section: 'observations' }, negative);
    // A real negative cosine is not missing meaning evidence; it must NOT reroute to
    // high-overlap Jaccard and turn a healthy CREATE into a merge suggestion.
    expect(result.action).toBe('CREATE'); expect(result.duplicate_check).toBeUndefined();
    expect(provenance(negDb, 'vec_state_entries', 2)?.basis).toBe('produced');
  }
  const db = fresh(), source = seedState(db, 'zebras gallop silently');
  plant(db, 'vec_state_entries', source.id, 'zebras gallop silently');
  const p = new WriterProvider();
  const healthy = await writeEntry(db, { type: 'observation', content: 'unrelated words entirely', section: 'observations' }, p);
  expect(healthy.action).toBe('MERGE_SUGGESTED');
  expect(healthy.similar_entry.similarity).toBe(1);
  expect(healthy.duplicate_check).toBeUndefined();
  expect(healthy.embedding).toBeUndefined(); // no saved entry to describe
  expect(p.queryCalls).toHaveLength(0);
  db.query("UPDATE state_entries SET embedding_status='complete' WHERE id=?").run(source.id); // old complete→complete writer
  const ineligible = await writeEntry(db, { type: 'observation', content: 'other nonoverlapping proposition', section: 'observations' }, p);
  expect(ineligible.action).toBe('CREATE');
  expect(ineligible.duplicate_check).toEqual({ route: 'hash_and_words', note: 'exact text and shared words only; a reworded duplicate would not be caught' });
  const noAttribution = new WriterProvider(); noAttribution.attribution = null;
  const words = await writeEntry(db, { type: 'observation', content: 'zebras gallop silently today', section: 'observations' }, noAttribution);
  expect(words.action).toBe('MERGE_SUGGESTED');
  expect(words.similar_entries[0].arm).toBe('jaccard');
  expect(words.duplicate_check.route).toBe('hash_and_words');
  const hashP = new WriterProvider();
  const exact = await writeEntry(db, { type: 'observation', content: 'other nonoverlapping proposition' }, hashP);
  expect(exact.action).toBe('REINFORCE'); expect(hashP.documentCalls).toHaveLength(0); expect(exact.duplicate_check).toBeUndefined();
  const skip = await writeEntry(db, { type: 'observation', content: 'other nonoverlapping proposition', skip_audn: true }, noAttribution);
  expect(skip.action).toBe('CREATE'); expect(skip.duplicate_check).toBeUndefined();
  const performance = checkAUDN(db, 'record', 'never-hashed', null, { type: 'agent_state', section: 'Session Performance' });
  expect(performance.duplicate_check).toBeUndefined();
});

test('AUDN propagates the document call cold-start miss, never invents a null cause, and never uses search_query', async () => {
  const db = fresh(), p = new WriterProvider(); p.vector = null; p.miss = 'service_starting';
  const out = await writeEntry(db, { type: 'observation', content: 'first coldstart write' }, p);
  expect(out.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail: 'service_starting' });
  expect(out.duplicate_check?.route).toBe('hash_and_words'); expect(out.embedding?.status).toBe('pending');
  expect(p.queryCalls).toHaveLength(0);
  const nullP = new WriterProvider(); nullP.vector = null;
  const unknown = await writeEntry(db, { type: 'observation', content: 'separate unavailable object', skip_audn: true }, nullP);
  expect(unknown.meaning_skipped).toBeUndefined(); expect(unknown.embedding?.reason).toBe('embedding_unavailable');
});

test('AUDN distinguishes known unavailability from an episode the document call itself opens', async () => {
  for (const knownAtStart of [true, false]) {
    const db = fresh(), p = new WriterProvider(); p.vector = null; p.miss = 'timeout';
    const fail = () => { Object.assign(p, { localUnavailable: { reason: 'broker_unavailable' as const } }); };
    if (knownAtStart) fail(); else p.beforeReturn = fail;
    const out = await writeEntry(db, { type: 'observation', content: 'known or newly unavailable text' }, p);
    expect(out.semantic_unavailable).toEqual({ reason: 'broker_unavailable', scope: 'local_project' });
    expect(out.meaning_skipped).toEqual(knownAtStart ? undefined : { reason: 'query_embedding_missed', detail: 'timeout' });
    expect(out.duplicate_check?.route).toBe('hash_and_words');
    expect(p.queryCalls).toHaveLength(0);
  }
});

test('merge coherence ignores ineligible retained rows but checks same-space eligible source pairs', async () => {
  for (const eligible of [true, false]) {
    const db = fresh(), a = seedState(db, 'alpha topic'), b = seedState(db, 'beta topic');
    plant(db, 'vec_state_entries', a.id, 'alpha topic', unit());
    plant(db, 'vec_state_entries', b.id, 'beta topic', unit(1));
    if (!eligible) db.query("UPDATE state_entries SET embedding_status='pending' WHERE id=?").run(b.id);
    const out = await mergeEntries(db, { source_entry_ids: [a.entryId, b.entryId], content: 'merged pair' }, new WriterProvider());
    expect(out.warning?.type).toBe(eligible ? 'LOW_SOURCE_COHERENCE' : undefined);
    const meta = db.query<{ metadata: string }, [string]>('SELECT metadata FROM state_entries WHERE entry_id=?').get(out.new_entry_id)!.metadata;
    expect(JSON.parse(meta).coherence_check).toBe(eligible ? undefined : 'skipped_no_embeddings');
    expect(provenance(db, 'vec_state_entries', db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(out.new_entry_id)!.id)?.basis).toBe('produced');
  }
});
test('U3 M2: batched merge resolves eligibility once and preserves caller-ordered warning pairs', async () => {
  const db = fresh(), rows = Array.from({ length: 20 }, (_, i) => {
    const row = seedState(db, `merge source ${i}`); plant(db, 'vec_state_entries', row.id, `merge source ${i}`, unit(i)); return row;
  }).reverse();
  let executions = 0;
  const observed = new Proxy(db, { get(target, property) {
    if (property === 'query' || property === 'prepare') return (sql: string) => {
      const statement = target[property](sql);
      if (!/FROM vector_provenance p\b/.test(sql)) return statement;
      return new Proxy(statement, { get(stmt, method) {
        const value = Reflect.get(stmt, method);
        return typeof value === 'function' ? (...args: any[]) => {
          if (method === 'all' || method === 'get') executions++;
          return value.apply(stmt, args);
        } : value;
      } });
    };
    const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const result = await mergeEntries(observed, { source_entry_ids: rows.map(row => row.entryId), content: 'merged independent source topics' }, new WriterProvider());
  expect(executions).toBeGreaterThan(0); expect(executions).toBeLessThanOrEqual(4);
  const expected = rows.flatMap((a, i) => rows.slice(i + 1).map(b => ({ entry_a: a.entryId, entry_b: b.entryId, similarity: 0 })));
  expect(result.warning?.low_pairs).toHaveLength(expected.length);
  for (const [i, pair] of expected.entries()) expect(result.warning?.low_pairs[i]).toEqual(pair);
});

test('state/file stale or retired claims do not overwrite a newer writer; unaffected sibling still gets provenance', async () => {
  for (const sink of drainSinks.slice(0, 2)) {
    for (const gone of [false, true]) {
      const db = fresh(), p = new WriterProvider();
      // CP-stm-111: both file chunks come from one READY source; a SQL-written sibling would withhold its readiness.
      const [bad, good] = sink.table === 'vec_project_files' ? seedReadyFiles(db, ['old text', 'good text'])
        : [sink.seed(db, 'old text'), seedState(db, 'good text').id];
      p.beforeReturn = () => {
        if (sink.table === 'vec_state_entries') {
          if (gone) db.query("UPDATE state_entries SET invalid_at=datetime('now') WHERE id=?").run(bad);
          else db.query("UPDATE state_entries SET content='new text',embedding_status='pending' WHERE id=?").run(bad);
        } else {
          if (gone) db.query('DELETE FROM project_files WHERE id=?').run(bad);
          else db.query("UPDATE project_files SET chunk_content='new text',embedding_status='pending' WHERE id=?").run(bad);
        }
      };
      expect(await sink.run(db, p)).toBe(1);
      expect(provenance(db, sink.table, bad)).toBeNull(); expect(rawVector(db, sink.table, bad)).toBeNull();
      expect(provenance(db, sink.table, good)?.basis).toBe('produced');
    }
  }
});

test('shared session sink accepts unchanged content after another window completes; old complete→complete sink invalidates', async () => {
  const db = fresh(), id = seedSession(db, 'unchanged session text'), p = new WriterProvider();
  p.beforeReturn = () => plant(db, 'vec_session_messages', id, 'unchanged session text', unit(1));
  expect(await embedPendingChunks(db, p, 16)).toBe(1);
  expect(provenance(db, 'vec_session_messages', id)?.embedding_path).toBe('batch');
  expect(getEligibleVector(db, 'vec_session_messages', id)?.[0]).toBe(1);
  // The old sink's physical writes, complete→complete last, before any audit.
  db.exec('BEGIN IMMEDIATE');
  db.query('DELETE FROM vec_session_messages WHERE rowid=?').run(id);
  db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)').run(id, unit(1));
  db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(id);
  db.exec('COMMIT');
  expect(provenance(db, 'vec_session_messages', id)).toBeNull();
  expect(getEligibleVector(db, 'vec_session_messages', id)).toBeNull();
});

test('session post-INSERT refusal leaves an earlier committed slice byte-exact and does not count the refusal', async () => {
  const db = fresh(), good = seedSession(db, 'slice one', 0), bad = seedSession(db, 'slice two', 1), p = new WriterProvider();
  refuseProvenance(db, 'vec_session_messages', bad);
  let first: { bytes: number[] | null; provenance: Record<string, unknown> | null } | undefined;
  const slicer = createSliceController({ budgetMs: 0, sleep: async () => {
    if (!first) first = { bytes: rawVector(db, 'vec_session_messages', good), provenance: provenance(db, 'vec_session_messages', good) };
  } });
  expect(await embedPendingChunks(db, p, 16, slicer)).toBe(1);
  if (!first) throw new Error('the real session sink did not yield between committed slices');
  expect(first?.provenance?.basis).toBe('produced');
  expect(rawVector(db, 'vec_session_messages', good)).toEqual(first.bytes);
  expect(provenance(db, 'vec_session_messages', good)).toEqual(first.provenance);
  expect(rawVector(db, 'vec_session_messages', bad)).toBeNull();
  expect(status(db, 'vec_session_messages', bad)).toBe('pending');
});

test('FTS-only repair invalidates provenance/pends even when metadata hashes agree; identical reindex preserves it', async () => {
  const db = fresh(), sessionDb = createOpenCodeTestDb(); opened.push(sessionDb);
  sessionDb.query('INSERT INTO project(id,worktree) VALUES (?,?)').run('proj_test', PROJECT_DIRS.MAIN);
  sessionDb.query('INSERT INTO session(id,project_id,title,time_created,time_updated) VALUES (?,?,?,?,?)')
    .run('ses_repair', 'proj_test', 'repair', 1, 1);
  sessionDb.query('INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)')
    .run('msg_repair', 'ses_repair', 1, 1, JSON.stringify({ role: 'user' }));
  sessionDb.query('INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)')
    .run('part_repair', 'msg_repair', 'ses_repair', 1, 1, JSON.stringify({ type: 'text', text: 'genuine indexed text' }));
  const p = new WriterProvider(); p.vector = null;
  await processSessionBatch({ sessionDb, samsDb: db, embeddingProvider: p, vecAvailable: true, ownership: testOwnership() });
  const id = db.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').get()!.id;
  plant(db, 'vec_session_messages', id, 'genuine indexed text');
  const pid = provenance(db, 'vec_session_messages', id)?.pid;
  db.exec('BEGIN IMMEDIATE');
  insertFtsRow(db, id, 'ses_repair', 0, 0, 'genuine indexed text');
  db.exec('COMMIT');
  expect(provenance(db, 'vec_session_messages', id)?.pid).toBe(pid);
  db.query('UPDATE session_content_fts SET content=? WHERE rowid=?').run('corrupt only FTS', id);
  db.exec('BEGIN IMMEDIATE');
  insertFtsRow(db, id, 'ses_repair', 0, 0, 'genuine indexed text');
  db.exec('COMMIT');
  expect(db.query<{ content: string }, [number]>('SELECT content FROM session_content_fts WHERE rowid=?').get(id)?.content).toBe('genuine indexed text');
  expect(provenance(db, 'vec_session_messages', id)).toBeNull();
  expect(status(db, 'vec_session_messages', id)).toBe('pending');
  expect(getEligibleVector(db, 'vec_session_messages', id)).toBeNull();
});

test('batch session producer stops when non-null vectors are refused, without reclaiming the same pending row forever', async () => {
  const db = fresh(), sessionDb = createOpenCodeTestDb(); opened.push(sessionDb);
  sessionDb.query('INSERT INTO project(id,worktree) VALUES (?,?)').run('proj_test', PROJECT_DIRS.MAIN);
  sessionDb.query('INSERT INTO session(id,project_id,title,time_created,time_updated) VALUES (?,?,?,?,?)')
    .run('ses_refuse', 'proj_test', 'refuse', 1, 1);
  sessionDb.query('INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)')
    .run('msg_refuse', 'ses_refuse', 1, 1, JSON.stringify({ role: 'user' }));
  sessionDb.query('INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)')
    .run('part_refuse', 'msg_refuse', 'ses_refuse', 1, 1, JSON.stringify({ type: 'text', text: 'saved words despite vector refusal' }));
  const p = new WriterProvider(); p.attribution = CPU_ATTR;
  const result = await processSessionBatch({ sessionDb, samsDb: db, embeddingProvider: p, vecAvailable: true, ownership: testOwnership() });
  expect(result.embedded).toBe(0); expect(p.batchCalls).toHaveLength(1);
  const id = db.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').get()!.id;
  expect(status(db, 'vec_session_messages', id)).toBe('pending');
  expect(provenance(db, 'vec_session_messages', id)).toBeNull();
  expect(db.query('SELECT rowid FROM session_content_fts WHERE session_content_fts MATCH ?').all('saved')).toHaveLength(1);
}, 2000);
