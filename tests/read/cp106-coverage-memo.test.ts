/** CP-stm-106 G-PERF follow-up. Discriminating checks that maintained coverage returns exactly 9f1a61e's results:
 * - counts and the ineligible set equal the two-pass reference after every mutation class, from this and another
 *   connection: inserts, deletes, re-embeds, status writes, vec0-only changes, orphans and their adoption, in-place
 *   provenance updates, REPLACE, legacy permissions and refusals, own and savepoint rollbacks, pruned logs, DDL;
 * - the log path is really used (replay, not a rebuild) and falls back to the reference when a trigger is missing;
 * - a KNN cut through eligibleCutSql reaches exactly the provenance join's vectors;
 * - the per-row currentness form selects exactly the materialised form's rows; small-list point fetches equal the scan.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { applyVecSchema, installProvenanceTriggers, VECTOR_PROVENANCE_MIGRATION_VERSION } from '../../src/core/schema.js';
import { FILE_LAYOUT_MIGRATION_VERSION } from '../../src/core/file-layout-schema.js';
import { FILE_SEARCH_OBSERVATION_MIGRATION_VERSION } from '../../src/core/file-search-observation-schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { spaceFromAttribution, storeVector, meaningUsable, eligibleRowidsSql, eligibleCutSql, getEligibleVectors, POINT_FETCH_LIMIT,
  legacySpaceForBinding, registerVectorSpace } from '../../src/embedding/vector-space.js';
import { coverage, coverageLogTriggerDefinitions, installCoverageLogTriggers, missingCoverageLogTriggers, observeCoverage, referenceCoverageCounts,
  INELIGIBLE_LIST_LIMIT } from '../../src/embedding/vector-coverage.js';
import { sourcedVectorRowidsSql, vectorFamily } from '../../src/embedding/vector-family.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'cp106-model-a', tokenizerArtifactManifest: 'cp106-tokenizer-a' };
const SPACE = spaceFromAttribution(ATTR)!;
const CPU = spaceFromAttribution({ ...ATTR, binding: 'cpu/q8' })!;
const TABLES = ['vec_state_entries', 'vec_project_files', 'vec_session_messages'] as const;
type Table = typeof TABLES[number];
const COLUMN = { vec_state_entries: 'content_embedding', vec_project_files: 'chunk_embedding', vec_session_messages: 'content_embedding' } as const;
const unit = (seed: number) => { const v = new Float32Array(768); v[seed % 768] = 0.6; v[(seed * 7 + 1) % 768] = 0.8; return v; };
const open: Database[] = [];
afterEach(() => { observeCoverage(null); for (const db of open.splice(0)) db.close(); Bun.gc(true); });

function connect(path: string): Database {
  const db = new Database(path, { create: true }); open.push(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000');
  expect(loadExtensions(db).vecLoaded).toBe(true);
  return db;
}
function fixture(): { path: string; a: Database } {
  const dir = createIsolatedTestDir('cp106-coverage-memo'); mkdirSync(dir, { recursive: true });
  const path = join(dir, 'sams.db');
  const a = connect(path);
  initializeProjectDatabase(a); applyVecSchema(a);
  for (const [key, value] of Object.entries({ project_id: 'home', project_name: 'home', project_uuid: 'home', session_counter: '25' })) {
    a.query('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }
  return { path, a };
}
let seed = 1;
function state(db: Database, store = true): number {
  const content = `coverage memo state ${seed++}`;
  const rowid = Number(db.query(`INSERT INTO state_entries (entry_id,type,title,content,section,actor_type,confidence,epistemic_status,storage_strength,tags,injection_priority)
    VALUES (?,'observation','t',?,'s','agent',0.9,'verified',1,'[]','SEARCH_AVAILABLE')`).run(`home:${seed}`, content).lastInsertRowid);
  if (store) expect(storeVector(db, { table: 'vec_state_entries', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
function file(db: Database, store = true): number {
  const content = `coverage memo file ${seed++}`;
  const fileId = Number(db.query(`INSERT INTO project_file_manifest (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
    VALUES (?,'f',0,0,'markdown','project_file','project','indexed')`).run(`f${seed}.md`).lastInsertRowid);
  const rowid = Number(db.query(`INSERT INTO project_files (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end)
    VALUES (?,'s','h',0,?,'h',1,2)`).run(fileId, content).lastInsertRowid);
  if (store) expect(storeVector(db, { table: 'vec_project_files', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
function session(db: Database, store = true): number {
  const content = `coverage memo session ${seed++}`, id = `ses_memo_${seed}`;
  const rowid = Number(db.query(`INSERT INTO session_message_embeddings (session_id,message_index,chunk_index,role,content_hash,content_preview)
    VALUES (?,1,0,'user','h',?)`).run(id, content).lastInsertRowid);
  db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,1,0,?)').run(rowid, id, content);
  certifyTestSessions(db, [id]);
  if (store) expect(storeVector(db, { table: 'vec_session_messages', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
const make = { vec_state_entries: state, vec_project_files: file, vec_session_messages: session } as const;
const source = (table: string) => vectorFamily(table)!.sourceTables[0]!;
const TRIGGER = { vec_state_entries: 'state', vec_project_files: 'files', vec_session_messages: 'sessions' } as const;

/** 9f1a61e's two-pass reference and the ineligible set by SQL, in their own snapshot. */
function reference(db: Database, table: string, space = SPACE) {
  db.exec('SAVEPOINT reference');
  try {
    const ids = eligibleRowidsSql(db, table, space);
    const ineligible = db.query<{ rowid: number }, any[]>(`SELECT rowid FROM (${sourcedVectorRowidsSql(table)})
      WHERE rowid NOT IN (${ids.sql}) ORDER BY rowid`).all(...ids.params).map(r => r.rowid);
    return { ...referenceCoverageCounts(db, table, ids), ineligible };
  } finally { db.exec('RELEASE reference'); }
}
function maintained(db: Database, table: string, space = SPACE) {
  db.exec('SAVEPOINT maintained');
  try { return coverage(db, table, eligibleRowidsSql(db, table, space)); } finally { db.exec('RELEASE maintained'); }
}
const events: { event: string; table: string; changed?: number }[] = [];
function watch() { events.length = 0; observeCoverage((event, table, changed) => events.push({ event, table, changed })); }
function expectExact(db: Database, label: string, referenceOnly: readonly string[] = []) {
  for (const table of TABLES) {
    const verdict = meaningUsable(db, table, SPACE), ref = reference(db, table), got = maintained(db, table);
    expect({ label, table, total: verdict.total, eligible: verdict.eligible }).toEqual({ label, table, total: ref.total, eligible: ref.eligible });
    // The reference form knows counts only; a cut then keeps the provenance join.
    expect({ label, table, ...got }).toEqual({ label, table, ...ref, ...(referenceOnly.includes(table) ? { ineligible: null } : {}) });
  }
}

describe('CP-106 maintained coverage equals the two-pass reference', () => {
  test('every mutation class, from this and another connection, mostly by replay', () => {
    const { path, a } = fixture();
    const b = connect(path);
    const ids = { state: [state(a), state(a), state(a)], file: [file(a), file(a)], session: [session(a), session(a), session(a)] };
    expectExact(a, 'initial');
    watch();
    state(b); file(b); session(b); session(b, false);
    expectExact(a, 'inserts with and without vectors');
    expect(events.filter(e => e.event === 'built')).toEqual([]);
    expect(events.some(e => e.event === 'replayed' && (e.changed ?? 0) > 0)).toBe(true);
    storeVector(b, { table: 'vec_session_messages', rowid: ids.session[0]!, sourceText: b.query<{ c: string }, [number]>(
      'SELECT content AS c FROM session_content_fts WHERE rowid=?').get(ids.session[0]!)!.c, vector: unit(999), attribution: ATTR, path: 'batch', replace: true });
    expectExact(a, 're-embed');
    const withdrawn = { vec_state_entries: ids.state[0]!, vec_project_files: ids.file[0]!, vec_session_messages: ids.session[1]! };
    for (const table of TABLES) b.query(`UPDATE ${source(table)} SET embedding_status='pending' WHERE id=?`).run(withdrawn[table]);
    expectExact(a, 'status write withdraws provenance; stale vector stays physical');
    for (const table of TABLES) b.query(`DELETE FROM ${table} WHERE rowid=?`).run(withdrawn[table]);
    expectExact(a, 'vec0 delete only (no trigger can see it)');
    for (const table of TABLES) {
      const next = b.query<{ m: number }, []>(`SELECT max(id) + 1 AS m FROM ${source(table)}`).get()!.m;
      b.query(`INSERT INTO ${table}(rowid,${COLUMN[table]}) VALUES (?,?)`).run(next, unit(next));
    }
    expectExact(a, 'orphan vectors (vec0 insert only)');
    state(b, false); file(b, false); session(b, false);
    expectExact(a, 'source rows adopt orphan rowids');
    b.query('DELETE FROM session_message_embeddings WHERE id=?').run(ids.session[2]!);
    b.query('DELETE FROM state_entries WHERE id=?').run(ids.state[1]!);
    expectExact(a, 'source deletes');
    registerVectorSpace(b, CPU);
    b.query('UPDATE vector_provenance SET space_id=? WHERE vec_table=? AND vec_rowid=?').run(CPU.spaceId, 'vec_project_files', ids.file[1]!);
    expectExact(a, 'in-place provenance update (no production writer; any writer must still be exact)');
    // REPLACE: the delete half fires no delete trigger (recursive_triggers off), so provenance survives on a pending row.
    const replaced = b.query<{ id: number; entry_id: string }, [number]>('SELECT id, entry_id FROM state_entries WHERE id=?').get(ids.state[2]!)!;
    b.query(`INSERT OR REPLACE INTO state_entries (id,entry_id,type,title,content,section,actor_type,confidence,epistemic_status,storage_strength,tags,injection_priority,embedding_status)
      VALUES (?,?,'observation','t','replaced','s','agent',0.9,'verified',1,'[]','SEARCH_AVAILABLE','pending')`).run(replaced.id, replaced.entry_id);
    expect(b.query("SELECT count(*) AS n FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=?").get(replaced.id)).toEqual({ n: 1 });
    expectExact(a, 'REPLACE leaves provenance on a pending row');
    const legacy = legacySpaceForBinding('webgpu/fp16')!;
    registerVectorSpace(b, legacy);
    const legacyRow = state(b, false);
    b.query("UPDATE state_entries SET embedding_status='complete' WHERE id=?").run(legacyRow);
    b.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(legacyRow, unit(4242));
    b.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES ('vec_state_entries',?,?,NULL,NULL,NULL,'legacy')`).run(legacyRow, legacy.spaceId);
    expectExact(a, 'legacy cohort without permission');
    b.query(`INSERT INTO vector_legacy_provisional(vec_table,legacy_space_id,label,basis,decided_at) VALUES ('vec_state_entries',?,?,'test','now')`)
      .run(legacy.spaceId, legacy.label);
    expectExact(a, 'legacy cohort provisionally eligible (new key)');
    b.query(`INSERT INTO vector_legacy_verdicts(vec_table,legacy_space_id,space_id,verdict,failing_pid,basis,decided_at)
      VALUES ('vec_state_entries',?,?,'refused',NULL,'test','now')`).run(legacy.spaceId, SPACE.spaceId);
    expectExact(a, 'legacy cohort refused');
    expect(events.filter(e => e.event === 'built')).toEqual([]);
  });

  test('own transaction, rollback and savepoint rollback with reused sequence numbers stay exact', () => {
    const { path, a } = fixture();
    const b = connect(path);
    const rows = [session(a), session(a), session(a), session(a)];
    expectExact(a, 'initial');
    a.exec('BEGIN IMMEDIATE');
    a.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[0]!);
    expectExact(a, 'own uncommitted status write');
    a.exec('ROLLBACK');
    watch();
    expectExact(a, 'after rollback');
    expect(events.some(e => e.event === 'built' && e.table === 'vec_session_messages')).toBe(true); // tag gone: rebuild
    a.exec('BEGIN IMMEDIATE');
    a.exec('SAVEPOINT s1');
    a.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[1]!);
    a.query('DELETE FROM vec_session_messages WHERE rowid=?').run(rows[3]!);
    expectExact(a, 'inside savepoint');
    a.exec('ROLLBACK TO s1');
    // The same sequence numbers are reused by different changes; the tags differ.
    a.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[2]!);
    expectExact(a, 'after savepoint rollback and a different change');
    a.exec('COMMIT');
    expectExact(a, 'committed');
    expectExact(b, 'other connection sees the committed state');
    // A snapshot opened before another connection commits keeps its view; afterwards the commit is counted.
    a.exec('BEGIN');
    const before = maintained(a, 'vec_session_messages');
    session(b);
    expect(maintained(a, 'vec_session_messages')).toEqual(before);
    a.exec('COMMIT');
    expectExact(a, 'after snapshot');
  });

  test('a pruned log, a missing trigger and DDL rebuild or fall back, exactly', () => {
    const { path, a } = fixture();
    const b = connect(path);
    const rows = [session(a), session(a), state(a), file(a)];
    expectExact(a, 'initial');
    // More than the retained window of entries arrives: the memo's last entry is pruned.
    b.exec('BEGIN');
    const fill = b.query("INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('vec_unrelated',1)");
    for (let i = 0; i < 70_000; i++) fill.run();
    b.exec('COMMIT');
    expect(b.query<{ n: number }, []>('SELECT count(*) AS n FROM vector_coverage_log').get()!.n).toBeLessThanOrEqual(66_560);
    b.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[0]!);
    watch();
    expectExact(a, 'after prune');
    expect(events.some(e => e.event === 'built' && e.table === 'vec_session_messages')).toBe(true);
    // A memo taken while the log was empty has no entry to check: a pruned first entry must still force a rebuild.
    b.exec('DELETE FROM vector_coverage_log');
    expectExact(a, 'empty log');
    b.query("UPDATE state_entries SET embedding_status='pending' WHERE id=?").run(rows[2]!);
    b.exec('BEGIN');
    for (let i = 0; i < 70_000; i++) fill.run();
    b.exec('COMMIT');
    expect(b.query("SELECT count(*) AS n FROM vector_coverage_log WHERE vec_table='vec_state_entries'").get()).toEqual({ n: 0 });
    expectExact(a, 'first entries pruned after an empty-log memo');
    // An empty-log memo, then a change whose entries are all deleted before the next call: the log is empty again,
    // but its AUTOINCREMENT high-water mark moved.
    b.exec('DELETE FROM vector_coverage_log');
    expectExact(a, 'empty log again');
    b.query('DELETE FROM state_entries WHERE id=?').run(rows[2]!); // its vector stays physical, now unsourced
    b.exec('DELETE FROM vector_coverage_log');
    watch();
    expectExact(a, 'every entry since an empty-log memo deleted');
    expect(events.some(e => e.event === 'built' && e.table === 'vec_state_entries')).toBe(true);
    // A missing trigger: the reference form answers while it is missing, and reinstalling rebuilds.
    b.exec('DROP TRIGGER vcl_sessions_delete');
    expect(missingCoverageLogTriggers(b).map(t => t.name)).toEqual(['vcl_sessions_delete']);
    b.query('DELETE FROM session_message_embeddings WHERE id=?').run(rows[1]!);
    watch();
    expectExact(a, 'trigger missing', ['vec_session_messages']);
    expect(events.filter(e => e.table === 'vec_session_messages').every(e => e.event === 'reference')).toBe(true);
    installProvenanceTriggers(b);
    expect(missingCoverageLogTriggers(b)).toEqual([]);
    watch();
    expectExact(a, 'trigger reinstalled');
    expect(events.some(e => e.event === 'built' && e.table === 'vec_session_messages')).toBe(true);
    // A source row removed by DDL fires no trigger: the schema change itself forces a rebuild.
    a.exec('CREATE TABLE ddl_probe(x)'); a.exec('DROP TABLE ddl_probe');
    watch();
    expectExact(a, 'schema change');
    expect(events.filter(e => e.event === 'built').length).toBe(3);
    expect(rows.length).toBe(4);
  });

  test('a file database memo serves fresh connections, validated in each one\'s own snapshot', () => {
    const { path, a } = fixture();
    const b = connect(path);
    const rows = [session(a), session(a), state(a), file(a)];
    expectExact(a, 'initial');
    watch();
    const c = connect(path); // a cross-project search opens a fresh connection per call
    expectExact(c, 'fresh connection reuses the memo');
    expect(events.filter(e => e.event === 'built')).toEqual([]);
    // Another connection's uncommitted memo: its last entry is invisible here, so this snapshot rebuilds.
    b.exec('BEGIN IMMEDIATE');
    b.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[0]!);
    session(b);
    expectExact(b, 'writer memo inside its own transaction');
    watch();
    expectExact(connect(path), 'reader does not see the writer\'s uncommitted memo');
    expect(events.some(e => e.event === 'built' && e.table === 'vec_session_messages')).toBe(true);
    // The writer rolls back; the same sequence numbers are reused by a different committed change.
    b.exec('ROLLBACK');
    b.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[1]!);
    expectExact(connect(path), 'after the writer rolled back and committed something else');
    expectExact(b, 'writer after rollback');
    expect(rows.length).toBe(4);
  });

  test('a memo taken from a never-written log stays with its connection; another database at the same path rebuilds', () => {
    // Upgraded copies (as the U6 fixtures) carry data but a log never written: no entry, no high-water mark.
    const neverLogged = (db: Database) => db.exec("DELETE FROM vector_coverage_log; DELETE FROM sqlite_sequence WHERE name='vector_coverage_log'");
    const release = () => { for (const db of open.splice(0)) { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } Bun.gc(true); };
    const one = fixture(), two = fixture();
    const place = (from: string) => { copyFileSync(from, one.path); for (const s of ['-wal', '-shm']) rmSync(one.path + s, { force: true }); };
    const rows = [session(one.a), session(one.a), state(one.a), file(one.a)];
    session(two.a); session(two.a); state(two.a);
    neverLogged(one.a);
    expectExact(one.a, 'never-written-log memo');
    watch();
    expectExact(connect(one.path), 'a fresh connection builds its own');
    expect(events.filter(e => e.event === 'built').length).toBe(3);
    // A copy whose one row changed and whose log was again never written: same chunks, same empty log, same mark.
    const variant = join(dirname(one.path), 'variant.db');
    release();
    copyFileSync(one.path, variant);
    const v = connect(variant);
    v.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[0]!);
    neverLogged(v);
    release();
    place(variant);
    watch();
    expectExact(connect(one.path), 'the variant at the same path');
    expect(events.filter(e => e.event === 'built').length).toBe(3);
    // A tagged memo; then an unrelated database at the same path.
    const again = connect(one.path);
    session(again);
    expectExact(again, 'tagged memo');
    release();
    place(two.path);
    watch();
    expectExact(connect(one.path), 'an unrelated database at the same path');
    expect(events.filter(e => e.event === 'built').length).toBe(3);
  });

  test('the ineligible set is exactly the sourced physical vectors outside the eligible set; limit gives null', () => {
    const { a } = fixture();
    const rows = [session(a), session(a), session(a), session(a)];
    a.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(rows[1]!);
    a.query("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages' AND vec_rowid=?").run(rows[3]!);
    a.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)').run(rows[3]! + 100_000, unit(77)); // orphan: not sourced
    expect(maintained(a, 'vec_session_messages')).toEqual({ total: 4, eligible: 2, ineligible: [rows[1]!, rows[3]!] });
    const insert = a.query("INSERT INTO session_message_embeddings (session_id,message_index,chunk_index,role,content_hash,content_preview) VALUES (?,1,0,'user','h','x')");
    const vec = a.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)');
    a.exec('BEGIN');
    for (let i = 0; i <= INELIGIBLE_LIST_LIMIT; i++) vec.run(Number(insert.run(`ses_over_${i}`).lastInsertRowid), unit(i));
    a.exec('COMMIT');
    const over = maintained(a, 'vec_session_messages');
    expect(over).toMatchObject({ total: INELIGIBLE_LIST_LIMIT + 5, eligible: 2, ineligible: null });
    expect({ total: over.total, eligible: over.eligible }).toEqual(referenceCoverageCounts(a, 'vec_session_messages', eligibleRowidsSql(a, 'vec_session_messages', SPACE)));
  });

  test('fresh and migrated databases carry the log and every trigger', () => {
    const { a } = fixture();
    expect(missingCoverageLogTriggers(a)).toEqual([]);
    // The prune trigger, plus AFTER INSERT/DELETE/UPDATE and BEFORE INSERT/UPDATE conflict-victim triggers on
    // vector_provenance and each of the three source tables: 21.
    const names = a.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'vcl_%' ORDER BY name").all().map(r => r.name);
    expect(names).toEqual(coverageLogTriggerDefinitions(a).map(t => t.name).sort());
    expect(names.length).toBe(21);
    watch();
    session(a); maintained(a, 'vec_session_messages'); session(a); maintained(a, 'vec_session_messages');
    expect(events.map(e => e.event)).toEqual(['built', 'replayed']);
  });
});

describe('CP-106 KNN cut through eligibleCutSql reaches exactly the provenance join', () => {
  const knn = (db: Database, table: Table, cut: { sql: string; params: unknown[] }) =>
    db.query<{ rowid: number; distance: number }, any[]>(`SELECT rowid, distance FROM ${table} WHERE ${COLUMN[table]} MATCH ? AND rowid IN (${cut.sql})
      AND k = 50 ORDER BY distance`).all(unit(3), ...cut.params);
  for (const table of TABLES) test(`${table}: none and few ineligible, another connection's commit, no snapshot`, () => {
    const { path, a } = fixture();
    const b = connect(path);
    const rows = Array.from({ length: 12 }, () => make[table](a));
    const scope = `SELECT x.id FROM ${source(table)} x`;
    const check = (label: string, expectPlain: boolean) => {
      a.exec('BEGIN');
      try {
        meaningUsable(a, table, SPACE);
        const cut = eligibleCutSql(a, table, SPACE, scope), joined = eligibleRowidsSql(a, table, SPACE, scope);
        expect({ label, plain: !cut.sql.includes('vector_provenance') }).toEqual({ label, plain: expectPlain });
        expect({ label, rows: knn(a, table, cut) }).toEqual({ label, rows: knn(a, table, joined) });
      } finally { a.exec('COMMIT'); }
    };
    check('all eligible', true);
    a.query(`UPDATE ${source(table)} SET embedding_status='pending' WHERE id=?`).run(rows[2]!); // stale vector stays
    registerVectorSpace(a, CPU);
    a.query('UPDATE vector_provenance SET space_id=? WHERE vec_table=? AND vec_rowid=?').run(CPU.spaceId, table, rows[5]!); // off-space
    a.query(`INSERT INTO ${table}(rowid,${COLUMN[table]}) VALUES (?,?)`).run(rows[11]! + 50, unit(7)); // orphan, out of scope
    check('few ineligible', true);
    b.query(`UPDATE ${source(table)} SET embedding_status='pending' WHERE id=?`).run(rows[8]!);
    check('after another connection commits', true);
    // An own write between the verdict and the cut is seen by the cut's own coverage read.
    a.exec('BEGIN');
    try {
      meaningUsable(a, table, SPACE);
      a.query(`UPDATE ${source(table)} SET embedding_status='pending' WHERE id=?`).run(rows[7]!);
      expect(knn(a, table, eligibleCutSql(a, table, SPACE, scope))).toEqual(knn(a, table, eligibleRowidsSql(a, table, SPACE, scope)));
    } finally { a.exec('ROLLBACK'); }
    expect(eligibleCutSql(a, table, SPACE, scope).sql).toContain('vector_provenance'); // no snapshot: the join
  });
});

describe('CP-106 per-row currentness equals the materialised current set', () => {
  test('provenance on rows of every status, including a pending row whose provenance survived (REPLACE-like writer)', () => {
    const { a } = fixture();
    for (const table of TABLES) {
      const rowids = [make[table](a), make[table](a), make[table](a), make[table](a)];
      const src = source(table);
      a.exec(`DROP TRIGGER IF EXISTS vp_${TRIGGER[table]}_status`);
      a.query(`UPDATE ${src} SET embedding_status='pending' WHERE id=?`).run(rowids[1]!);
      a.query(`UPDATE ${src} SET embedding_status='in_progress' WHERE id=?`).run(rowids[2]!);
      a.query(`UPDATE ${src} SET embedding_status='failed' WHERE id=?`).run(rowids[3]!);
      const family = vectorFamily(table)!;
      const predicate = eligibleRowidsSql(a, table, SPACE);
      expect(predicate.sql).toContain(family.currentPredicateSql!('p.vec_rowid'));
      const materialised = { ...predicate, sql: predicate.sql.replace(family.currentPredicateSql!('p.vec_rowid'), `p.vec_rowid IN (${family.currentRowidsSql})`) };
      const run = (q: { sql: string; params: unknown[] }) => a.query<{ vec_rowid: number }, any[]>(q.sql).all(...q.params).map(r => r.vec_rowid).sort((x, y) => x - y);
      expect(run(predicate)).toEqual(run(materialised));
      expect(run(predicate)).toEqual([rowids[0]!]);
    }
  });
});

describe('CP-106 small-list vector fetch', () => {
  test('point lookups return exactly the scan form\'s rowids and bytes, ineligible rows excluded', () => {
    const { a } = fixture();
    const rows = Array.from({ length: 12 }, () => state(a));
    a.query("UPDATE state_entries SET embedding_status='pending' WHERE id=?").run(rows[3]!);
    a.query("DELETE FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(rows[5]!);
    a.query('DELETE FROM vec_state_entries WHERE rowid=?').run(rows[7]!);
    const requested = [...rows].reverse().concat([rows[0]!, 999_999]);
    expect(requested.length).toBeLessThanOrEqual(POINT_FETCH_LIMIT);
    const point = getEligibleVectors(a, 'vec_state_entries', requested, SPACE);
    const eligible = eligibleRowidsSql(a, 'vec_state_entries', SPACE, 'SELECT value FROM json_each(?)', [JSON.stringify(requested)]);
    const scan = a.query<{ rowid: number; embedding: Uint8Array }, any[]>(`SELECT rowid, content_embedding AS embedding FROM vec_state_entries
      WHERE rowid IN (${eligible.sql})`).all(...eligible.params);
    // Callers read the map by rowid; its iteration order is not part of the result. (The scan follows the eligible list's
    // order, which groups rows by provenance space; the point form is in rowid order.)
    expect([...point.keys()].sort((x, y) => x - y)).toEqual(scan.map(r => r.rowid).sort((x, y) => x - y));
    for (const r of scan) { const v = point.get(r.rowid)!; expect(Buffer.from(v.buffer, v.byteOffset, v.byteLength).equals(Buffer.from(r.embedding))).toBe(true); }
    expect([...point.keys()].sort((x, y) => x - y)).toEqual(rows.filter((_, i) => ![3, 5, 7].includes(i)).sort((x, y) => x - y));
  });
});

describe('CP-106 coverage log sees every row change: REPLACE victims, rowid aliases, prune restore (cross-family M1/M2/S1)', () => {
  const UNIQUE = { vec_state_entries: ['entry_id'], vec_project_files: ['file_id', 'section_key', 'chunk_index'],
    vec_session_messages: ['session_id', 'message_index', 'chunk_index'] } as const;
  const columnsOf = (db: Database, table: string) => db.query<{ name: string }, [string]>(
    "SELECT name FROM pragma_table_info(?) WHERE name <> 'id' ORDER BY cid").all(table).map(r => r.name).join(',');
  const knn = (db: Database, table: Table, cut: { sql: string; params: unknown[] }) =>
    db.query<{ rowid: number; distance: number }, any[]>(`SELECT rowid, distance FROM ${table} WHERE ${COLUMN[table]} MATCH ? AND rowid IN (${cut.sql})
      AND k = 50 ORDER BY distance`).all(unit(3), ...cut.params);
  /** The native cut, in one snapshot, reaches exactly the provenance join's vectors. */
  function expectCutExact(db: Database, table: Table, label: string) {
    db.exec('BEGIN');
    try {
      const scope = `SELECT x.id FROM ${source(table)} x`;
      expect({ label, table, rows: knn(db, table, eligibleCutSql(db, table, SPACE, scope)) })
        .toEqual({ label, table, rows: knn(db, table, eligibleRowidsSql(db, table, SPACE, scope)) });
    } finally { db.exec('COMMIT'); }
  }
  const pragmas = (db: Database) => { db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF'); return db; };

  for (const table of TABLES) test(`${table}: REPLACE conflicts on the secondary unique key, by INSERT and by UPDATE`, () => {
    const { path, a } = fixture(); pragmas(a);
    const b = pragmas(connect(path));
    const src = source(table), cols = columnsOf(a, src);
    const [x, y, z] = [make[table](a), make[table](a), make[table](a)];
    make[table](a);
    expectExact(a, 'initial');
    // Control: REPLACE keeping the same id (its victim is the new row's own key).
    b.query(`INSERT OR REPLACE INTO ${src}(id,${cols}) SELECT id,${cols} FROM ${src} WHERE id=?`).run(x);
    expectExact(a, 'same-id REPLACE');
    expectCutExact(a, table, 'same-id REPLACE');
    // The reviewer's M1: REPLACE copying the unique key without the id deletes row x and inserts a new id.
    b.query(`INSERT OR REPLACE INTO ${src}(${cols}) SELECT ${cols} FROM ${src} WHERE id=?`).run(x);
    expect(b.query(`SELECT 1 FROM ${src} WHERE id=?`).get(x)).toBeNull();
    expectExact(a, 'unique-key REPLACE deleted a different row');
    expectCutExact(a, table, 'unique-key REPLACE');
    // UPDATE OR REPLACE moving y onto z's unique key deletes z.
    const key = UNIQUE[table];
    b.query(`UPDATE OR REPLACE ${src} SET ${key.map(c => `${c}=(SELECT ${c} FROM ${src} WHERE id=?)`).join(',')} WHERE id=?`).run(...key.map(() => z), y);
    expect(b.query(`SELECT 1 FROM ${src} WHERE id=?`).get(z)).toBeNull();
    expectExact(a, 'UPDATE OR REPLACE deleted a different row');
    expectCutExact(a, table, 'UPDATE OR REPLACE');
  });

  test('provenance REPLACE on another row\'s pid: counts and the KNN cut stay exact', () => {
    const { path, a } = fixture(); pragmas(a);
    const b = pragmas(connect(path));
    const [x, y] = [state(a), state(a)];
    expectExact(a, 'initial');
    const pid = (id: number) => b.query<{ pid: number }, [number]>("SELECT pid FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=?").get(id)?.pid;
    b.query(`INSERT OR REPLACE INTO vector_provenance(pid,vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      SELECT ?,vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis FROM vector_provenance
      WHERE vec_table='vec_state_entries' AND vec_rowid=?`).run(pid(x)!, y);
    expect(pid(x)).toBeUndefined(); // x's provenance was the conflict victim
    expectExact(a, 'INSERT OR REPLACE onto another pid');
    expectCutExact(a, 'vec_state_entries', 'INSERT OR REPLACE onto another pid');
    const z = state(a);
    expectExact(a, 'before UPDATE OR REPLACE');
    b.query("UPDATE OR REPLACE vector_provenance SET pid=? WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(pid(y)!, z);
    expect(pid(y)).toBeUndefined();
    expectExact(a, 'UPDATE OR REPLACE onto another pid');
    expectCutExact(a, 'vec_state_entries', 'UPDATE OR REPLACE onto another pid');
  });

  for (const table of TABLES) test(`${table}: a key moved through rowid, _rowid_ or oid is logged`, () => {
    const { path, a } = fixture(); pragmas(a);
    const b = pragmas(connect(path));
    const src = source(table);
    const [x, y] = [make[table](a), make[table](a)];
    b.query(`UPDATE ${src} SET embedding_status='pending' WHERE id=?`).run(y);
    expectExact(a, 'initial');
    expectCutExact(a, table, 'initial');
    // The reviewer's swap: x (eligible) and y (pending) exchange source keys; no physical vector changes.
    b.query(`UPDATE ${src} SET rowid=1000000 WHERE id=?`).run(x);
    b.query(`UPDATE ${src} SET _rowid_=? WHERE id=?`).run(x, y);
    b.query(`UPDATE ${src} SET oid=? WHERE id=1000000`).run(y);
    expectExact(a, 'keys swapped through rowid aliases');
    expectCutExact(a, table, 'keys swapped through rowid aliases');
    // Other spellings SQLite accepts: case, quoting, a row-value SET.
    b.query(`UPDATE ${src} SET OID=2000000 WHERE id=?`).run(x);
    b.query(`UPDATE ${src} SET (embedding_status, "_rowid_") = ('complete', ?) WHERE id=2000000`).run(x);
    expectExact(a, 'aliases in other spellings');
    expectCutExact(a, table, 'aliases in other spellings');
    // Controls: the named key and an UPSERT moving it.
    b.query(`UPDATE ${src} SET id=id+100 WHERE id=?`).run(x);
    expectExact(a, 'UPDATE SET id');
    const cols = columnsOf(b, src);
    b.query(`INSERT INTO ${src}(${cols}) SELECT ${cols} FROM ${src} WHERE id=? ON CONFLICT DO UPDATE SET id=id+100`).run(y);
    expectExact(a, 'UPSERT DO UPDATE SET id');
  });

  test('a foreign-key cascade from the file manifest is logged (plain DELETE and a REPLACE on the parent)', () => {
    const { path, a } = fixture(); pragmas(a);
    const b = pragmas(connect(path));
    const [x, y] = [file(a), file(a)];
    expectExact(a, 'initial');
    const parent = (id: number) => b.query<{ file_id: number }, [number]>('SELECT file_id FROM project_files WHERE id=?').get(id)!.file_id;
    b.query('DELETE FROM project_file_manifest WHERE id=?').run(parent(x));
    expectExact(a, 'cascade from DELETE');
    const p = parent(y);
    b.query(`INSERT OR REPLACE INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
      SELECT file_path,'changed',file_mtime,file_size,parser_type,file_category,write_authority,index_status FROM project_file_manifest WHERE id=?`).run(p);
    expect(b.query('SELECT 1 FROM project_files WHERE id=?').get(y)).toBeNull();
    expectExact(a, 'cascade from a REPLACE conflict on the parent');
  });

  test('startup restores a missing or altered prune trigger, and the log stays bounded', () => {
    const { a } = fixture(); pragmas(a);
    const id = state(a);
    const toggle = a.query("UPDATE state_entries SET embedding_status=CASE embedding_status WHEN 'complete' THEN 'pending' ELSE 'complete' END WHERE id=?");
    for (const damage of ['DROP TRIGGER vcl_prune', "DROP TRIGGER vcl_prune; CREATE TRIGGER vcl_prune AFTER INSERT ON vector_coverage_log WHEN 0 BEGIN SELECT 1; END"]) {
      a.exec(damage);
      expect(missingCoverageLogTriggers(a).map(t => t.name)).toEqual(['vcl_prune']);
      watch();
      expectExact(a, `prune damaged: ${damage.slice(0, 20)}`, TABLES); // the reference form has no ineligible list
      expect(events.every(e => e.event === 'reference')).toBe(true); // exact, by the reference path, while it is damaged
      prepareVectorRecoveryStartup(a);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      a.exec('BEGIN'); for (let i = 0; i < 70_000; i++) toggle.run(id); a.exec('COMMIT');
      expect(a.query<{ n: number }, []>('SELECT count(*) AS n FROM vector_coverage_log').get()!.n).toBeLessThanOrEqual(66_559);
      expectExact(a, 'after restore');
    }
  });
});

describe('CP-106 coverage refuses uniqueness constraints its victim triggers do not model (cross-family M3)', () => {
  const pragmas = (db: Database) => { db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF'); return db; };
  /** Counts only (both the verdict and the maintained call) against the reference, whichever path answers. */
  const expectCounts = (db: Database, label: string) => {
    for (const table of TABLES) {
      const ref = reference(db, table), verdict = meaningUsable(db, table, SPACE), got = maintained(db, table);
      expect({ label, table, verdict: [verdict.total, verdict.eligible], maintained: [got.total, got.eligible] })
        .toEqual({ label, table, verdict: [ref.total, ref.eligible], maintained: [ref.total, ref.eligible] });
    }
  };
  const paths = (db: Database, table: string) => { watch(); maintained(db, table); return events.filter(e => e.table === table).map(e => e.event); };
  const cutEqualsJoin = (db: Database, label: string) => {
    db.exec('BEGIN');
    try {
      const scope = 'SELECT x.id FROM state_entries x', run = (cut: { sql: string; params: unknown[] }) =>
        db.query<{ rowid: number }, any[]>(`SELECT rowid FROM vec_state_entries WHERE content_embedding MATCH ? AND rowid IN (${cut.sql}) AND k = 50 ORDER BY distance`)
          .all(unit(3), ...cut.params).map(r => r.rowid);
      expect({ label, rows: run(eligibleCutSql(db, 'vec_state_entries', SPACE, scope)) })
        .toEqual({ label, rows: run(eligibleRowidsSql(db, 'vec_state_entries', SPACE, scope)) });
    } finally { db.exec('COMMIT'); }
  };

  test('a NOCASE unique index on provenance (vec_table,vec_rowid): reference path; the BINARY duplicate keeps the fast path', () => {
    for (const collation of ['BINARY', 'NOCASE'] as const) {
      const { a } = fixture(); pragmas(a);
      state(a); expectExact(a, `${collation}: initial`);
      a.exec(`CREATE UNIQUE INDEX probe_provenance_${collation} ON vector_provenance(vec_table COLLATE ${collation},vec_rowid)`);
      installCoverageLogTriggers(a);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      maintained(a, 'vec_state_entries');
      // The reviewer's probe: under NOCASE, the upper-cased replacement deletes the lower-case row, a different key.
      a.exec(`INSERT OR REPLACE INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
        SELECT upper(vec_table),vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis FROM vector_provenance WHERE vec_table='vec_state_entries'`);
      expectExact(a, `${collation}: upper-case provenance REPLACE`, collation === 'NOCASE' ? TABLES : []);
      cutEqualsJoin(a, `${collation}: upper-case provenance REPLACE`);
      expect(paths(a, 'vec_state_entries')).toEqual([collation === 'NOCASE' ? 'reference' : 'replayed']);
    }
  });

  test('a NOCASE unique index on state_entries.entry_id: reference path after reinstall; the BINARY index keeps the fast path', () => {
    for (const collation of ['BINARY', 'NOCASE'] as const) {
      const { a } = fixture(); pragmas(a);
      const id = state(a);
      const entry = a.query<{ entry_id: string }, [number]>('SELECT entry_id FROM state_entries WHERE id=?').get(id)!.entry_id;
      a.exec(`CREATE UNIQUE INDEX probe_entry_${collation} ON state_entries(entry_id COLLATE ${collation})`);
      installCoverageLogTriggers(a);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      maintained(a, 'vec_state_entries');
      a.query(`INSERT OR REPLACE INTO state_entries(entry_id,type,content,actor_type,embedding_status) VALUES (?,'observation','text','agent','complete')`)
        .run(entry.toUpperCase());
      if (collation === 'NOCASE') expect(a.query('SELECT 1 FROM state_entries WHERE id=?').get(id)).toBeNull();
      expectExact(a, `${collation}: case-variant entry_id REPLACE`, collation === 'NOCASE' ? ['vec_state_entries'] : []);
      cutEqualsJoin(a, `${collation}: case-variant entry_id REPLACE`);
      expect(paths(a, 'vec_state_entries')).toEqual([collation === 'NOCASE' ? 'reference' : 'replayed']);
    }
  });

  test('a partial unique index: a predicate-only update that deletes a row is counted exactly (reference path after reinstall)', () => {
    const { a } = fixture(); pragmas(a);
    const [x, y] = [state(a), state(a)];
    a.query('UPDATE state_entries SET confidence=0.1 WHERE id=?').run(x);
    a.exec('CREATE UNIQUE INDEX probe_partial_title ON state_entries(title) WHERE confidence>=0.5');
    installCoverageLogTriggers(a);
    expect(missingCoverageLogTriggers(a)).toEqual([]);
    expectCounts(a, 'partial index installed');
    a.query('UPDATE OR REPLACE state_entries SET confidence=0.2 WHERE id=?').run(x); // control: predicate still false
    expectCounts(a, 'predicate still false');
    a.query('UPDATE OR REPLACE state_entries SET confidence=0.9 WHERE id=?').run(x); // predicate true: y is the victim
    expect(a.query('SELECT 1 FROM state_entries WHERE id=?').get(y)).toBeNull();
    expectCounts(a, 'predicate became true and deleted another row');
    cutEqualsJoin(a, 'predicate became true');
    expect(paths(a, 'vec_state_entries')).toEqual(['reference']);
    // Dropping the index returns the family to the maintained path.
    a.exec('DROP INDEX probe_partial_title');
    expect(paths(a, 'vec_state_entries')).toEqual(['built']);
  });
  test('a unique index repeating a provenance column is not mistaken for (vec_table, vec_rowid)', () => {
    for (const columns of ['vec_table,vec_table', 'vec_rowid,vec_table'] as const) { // the second is the genuine-key control
      const { a } = fixture(); pragmas(a);
      const [x, y] = [state(a), state(a)];
      a.query("DELETE FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(y);
      a.exec(`CREATE UNIQUE INDEX probe_repeat ON vector_provenance(${columns})`);
      installCoverageLogTriggers(a);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      expectExact(a, `${columns}: initial`);
      a.query(`INSERT OR REPLACE INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
        SELECT vec_table,?,space_id,execution_binding,embedding_path,input_sha256,basis FROM vector_provenance
        WHERE vec_table='vec_state_entries' AND vec_rowid=?`).run(y, x);
      if (columns === 'vec_table,vec_table') expect(a.query("SELECT 1 FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=?").get(x)).toBeNull();
      expectExact(a, `${columns}: provenance REPLACE for another rowid`);
      cutEqualsJoin(a, `${columns}: provenance REPLACE for another rowid`);
      expect(paths(a, 'vec_state_entries')).toEqual(['replayed']);
    }
  });
  test('M3-C: REPLACE substituting a NOT NULL key column default for NULL (shipped session chunk_index) is logged', () => {
    for (const value of [null, 0] as const) { // 0 is the control: the same victim without the substitution
      const { a } = fixture(); pragmas(a);
      const victim = session(a);
      const sid = a.query<{ s: string }, [number]>('SELECT session_id AS s FROM session_message_embeddings WHERE id=?').get(victim)!.s;
      expectExact(a, `insert ${value}: initial`);
      a.query(`INSERT OR REPLACE INTO session_message_embeddings (session_id,message_index,chunk_index,role,content_hash,content_preview,embedding_status)
        VALUES (?,1,?,'user','h','text','complete')`).run(sid, value);
      expect(a.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(victim)).toBeNull();
      expectExact(a, `insert ${value}: REPLACE deleted the chunk-0 row`);
      expect(paths(a, 'vec_session_messages')).toEqual(['replayed']);
    }
    for (const value of [null, 0] as const) {
      const { a } = fixture(); pragmas(a);
      const victim = session(a); // chunk 0
      const sid = a.query<{ s: string }, [number]>('SELECT session_id AS s FROM session_message_embeddings WHERE id=?').get(victim)!.s;
      const mover = Number(a.query(`INSERT INTO session_message_embeddings (session_id,message_index,chunk_index,role,content_hash,content_preview)
        VALUES (?,1,1,'user','h','mover')`).run(sid).lastInsertRowid);
      a.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,1,1,?)').run(mover, sid, 'mover');
      expect(storeVector(a, { table: 'vec_session_messages', rowid: mover, sourceText: 'mover', vector: unit(4321), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
      expectExact(a, `update ${value}: initial`);
      a.query('UPDATE OR REPLACE session_message_embeddings SET chunk_index=? WHERE id=?').run(value, mover);
      expect(a.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(victim)).toBeNull();
      expectExact(a, `update ${value}: UPDATE OR REPLACE deleted the chunk-0 row`);
      expect(paths(a, 'vec_session_messages')).toEqual(['replayed']);
    }
  });

  test('M3-D: a BINARY unique index on a NOCASE or RTRIM column keeps the fast path and logs its victims', () => {
    for (const [collation, kept, moved] of [['NOCASE', 'A', 'a'], ['RTRIM', 'a ', 'a'], ['BINARY', 'A', 'a']] as const) {
      const { a } = fixture(); pragmas(a);
      const [x, y] = [state(a), state(a)];
      a.exec(`ALTER TABLE state_entries ADD COLUMN probe_key TEXT COLLATE ${collation}`);
      a.query('UPDATE state_entries SET probe_key=? WHERE id=?').run(moved, x);
      a.query('UPDATE state_entries SET probe_key=? WHERE id=?').run(kept, y);
      a.exec('CREATE UNIQUE INDEX probe_binary_key ON state_entries(probe_key COLLATE BINARY)');
      installCoverageLogTriggers(a);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      expectExact(a, `${collation}: initial`);
      // Equal under the column's collation (NOCASE, RTRIM), different under the BINARY index: y is the victim.
      a.query('UPDATE OR REPLACE state_entries SET probe_key=? WHERE id=?').run(kept, x);
      expect(a.query('SELECT 1 FROM state_entries WHERE id=?').get(y)).toBeNull();
      expectExact(a, `${collation}: UPDATE OR REPLACE onto a key the column collation calls equal`);
      cutEqualsJoin(a, `${collation}: column-collation-equal key`);
      expect(paths(a, 'vec_state_entries')).toEqual(['replayed']);
    }
  });
});

/** CP-stm-106 final merge: the runtime companion to V-21's schema.ts pin (tests/static/embedding-module-ownership.test.ts).
 * schema.ts interpolates the log table's DDL and calls installCoverageLogTriggers, but the 21 trigger definitions are
 * generated in vector-coverage.ts, which no static pin reads. This pins what a database actually stores, so a change to
 * them is deliberate (re-pin here, with its reason) rather than silent. */
describe('CP-106 V-21 companion: the stored coverage-log schema is pinned (fresh and migration-18 paths)', () => {
  // Pinned at the final merge from the G-PERF definitions (SAMS 30239c9); fresh and migration-18 paths give the same value.
  const COVERAGE_SCHEMA_SHA256 = '84d8d2cd3ce4aa2346b07968704ed55b7de97205e6c4e53536792fdce71db82b';
  // Same normalization as vector-coverage.ts `normalized`: the prune trigger is stored from CORE_DDL's IF NOT EXISTS form
  // on one path and from the plain form on the other.
  const norm = (sql: string) => sql.replace(/\bIF\s+NOT\s+EXISTS\s+/i, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
  const stored = (db: Database) => db.query<{ type: string; name: string; sql: string }, []>(
    "SELECT type, name, sql FROM sqlite_master WHERE (type='trigger' AND name LIKE 'vcl_%') OR (type='table' AND name='vector_coverage_log') ORDER BY type, name").all();
  const digest = (db: Database) => createHash('sha256')
    .update(stored(db).map(r => `${r.type} ${r.name}\n${norm(r.sql)}`).join('\n\n'), 'utf8').digest('hex');
  const shape = (db: Database) => {
    const rows = stored(db);
    return { tables: rows.filter(r => r.type === 'table').map(r => r.name), triggers: rows.filter(r => r.type === 'trigger').length };
  };

  test('a fresh database stores the log table and exactly the 21 pinned triggers', () => {
    const { a } = fixture();
    expect(shape(a)).toEqual({ tables: ['vector_coverage_log'], triggers: 21 });
    expect(missingCoverageLogTriggers(a)).toEqual([]);
    expect(digest(a)).toBe(COVERAGE_SCHEMA_SHA256);
  });

  test('migration 18 applied to a database without the log installs the same pinned schema', () => {
    const { a } = fixture();
    // A database whose migration 18 has not run: no log, no vcl_* triggers, slot 18 unstamped (dropping the table drops vcl_prune).
    for (const { name } of a.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'vcl_%'").all()) {
      a.exec(`DROP TRIGGER IF EXISTS ${name}`);
    }
    a.exec('DROP TABLE vector_coverage_log');
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(VECTOR_PROVENANCE_MIGRATION_VERSION);
    // CP-stm-111: a database without 18 has no 19 either (19 refuses a missing predecessor); it re-applies after 18.
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(FILE_LAYOUT_MIGRATION_VERSION);
    // CP-stm-113 likewise needs genuine 19: this pre-18 fixture cannot already be stamped 20.
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(FILE_SEARCH_OBSERVATION_MIGRATION_VERSION);
    // CP-stm-108: and genuine 20 before 21.
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(21);
    // CP-stm-126: and genuine 21 before 22 (its columns stay; its re-entry is exact).
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(22);
    // CP-stm-128: and genuine 22 before 23 (its column stays; its re-entry is exact).
    a.query('DELETE FROM schema_migrations WHERE version = ?').run(23);
    expect(shape(a)).toEqual({ tables: [], triggers: 0 });
    const run = runMigrations(a);
    expect(run.success).toBe(true);
    expect(run.applied).toEqual([VECTOR_PROVENANCE_MIGRATION_VERSION, FILE_LAYOUT_MIGRATION_VERSION,
      FILE_SEARCH_OBSERVATION_MIGRATION_VERSION, 21, 22, 23]);
    expect(shape(a)).toEqual({ tables: ['vector_coverage_log'], triggers: 21 });
    expect(digest(a)).toBe(COVERAGE_SCHEMA_SHA256);
  });

  test('CONTROL: the digest discriminates an altered trigger that keeps its name and count', () => {
    const { a } = fixture();
    expect(digest(a)).toBe(COVERAGE_SCHEMA_SHA256);
    a.exec('DROP TRIGGER vcl_prune; CREATE TRIGGER vcl_prune AFTER INSERT ON vector_coverage_log WHEN NEW.seq % 2048 = 0 BEGIN DELETE FROM vector_coverage_log WHERE seq <= NEW.seq - 65536; END');
    expect(shape(a)).toEqual({ tables: ['vector_coverage_log'], triggers: 21 });
    expect(digest(a)).not.toBe(COVERAGE_SCHEMA_SHA256);
  });
});
