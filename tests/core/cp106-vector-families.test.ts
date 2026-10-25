import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import * as schema from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { BLOB_FAMILY, createBlobFixture, enrollBlobFixture } from '../fixtures/cp106-blob-family.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// Optional runtime loaders keep whole-a8615f9 discovery intact. The feature contract is
// asserted explicitly; internal semantic reverts (not import failure) prove the guards.
const registryPath = '../../src/embedding/vector-family.js';
const spacesPath = '../../src/embedding/vector-space.js';
const registry: typeof import('../../src/embedding/vector-family.js') | null = await import(registryPath).catch(() => null);
const spaces: typeof import('../../src/embedding/vector-space.js') | null = await import(spacesPath).catch(() => null);
const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'fixture-model', tokenizerArtifactManifest: 'fixture-tokenizer' };
const unit = (cos = 1) => { const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function api() {
  expect(registry, 'compiled vector-family registry feature contract').not.toBeNull();
  expect(spaces, 'generic store/eligibility feature contract').not.toBeNull();
  expect(typeof registry?.registerVectorFamily).toBe('function');
  return { r: registry!, v: spaces! };
}
function fixture(blob = false, path = ':memory:') {
  const { r, v } = api();
  const db = new Database(path, { create: true }); opened.push(db);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON'); initializeProjectDatabase(db);
  expect(loadExtensions(db).vecLoaded).toBe(true); schema.applyVecSchema(db);
  if (blob) { enrollBlobFixture(r); createBlobFixture(db); schema.installProvenanceTriggers(db); }
  return { db, r, v, q: v.spaceFromAttribution(ATTR)! };
}
function blobStore(db: Database) {
  const { v } = api(); const text = v.vectorSourceRow(db, BLOB_FAMILY, 1)!.text;
  return v.storeVector(db, { table: BLOB_FAMILY, rowid: 1, sourceText: text, vector: unit(), attribution: ATTR, path: 'batch', replace: true });
}
function publish(db: Database) { db.exec("UPDATE fixture_vector_sets SET state='embedded' WHERE id=1"); }
function state(db: Database, cosine = 1): number {
  const { v } = api();
  const id = Number(db.query("INSERT INTO state_entries(entry_id,type,content,actor_type) VALUES(?,'observation','state input','agent')").run(`fixture:${crypto.randomUUID()}`).lastInsertRowid);
  expect(v.storeVector(db, { table: 'vec_state_entries', rowid: id, sourceText: 'state input', vector: unit(cosine), attribution: ATTR, path: 'scalar' }).stored).toBe(true);
  return id;
}
function knownLegacy(db: Database, id: number): string {
  const { v } = api(), legacy = v.legacySpaceForBinding('webgpu/fp16')!;
  db.query("UPDATE vector_provenance SET space_id=?,basis='legacy',input_sha256=NULL WHERE vec_table='vec_state_entries' AND vec_rowid=?")
    .run(legacy.spaceId, id);
  db.query(`INSERT INTO vector_legacy_provisional(vec_table,legacy_space_id,label,basis,decided_at)
    VALUES('vec_state_entries',?,?,'boundary fixture',datetime('now'))`).run(legacy.spaceId, legacy.label);
  return legacy.spaceId;
}

describe('CP106 compiled generic vector families and hard binding boundaries', () => {
  test('direct legacy fetch respects the active concrete space, not only its matching label/dimension', () => {
    const { db, v, q } = fixture(), id = state(db); knownLegacy(db, id);
    const different = v.spaceFromAttribution({ ...ATTR, modelArtifactManifest: 'different exact model files' })!;
    expect(different.label).toBe(q.label); expect(different.dimensions).toBe(q.dimensions); expect(different.spaceId).not.toBe(q.spaceId);
    expect(v.meaningUsable(db, 'vec_state_entries', different).reason).toBe('model_files_differ');
    expect(v.getEligibleVector(db, 'vec_state_entries', id, q)).toEqual(unit());
    expect(v.getEligibleVector(db, 'vec_state_entries', id, different)).toBeNull();
    expect(v.eligibleSpaces(db, 'vec_state_entries', different)).toEqual([]);
  });

  test('undeclared-table legacy label constrains direct eligibility, with a same-label provisional control', () => {
    const { db, v, q } = fixture(), id = state(db); knownLegacy(db, id);
    const cpu = v.legacySpaceForBinding('cpu/q8')!;
    db.query("UPDATE vector_table_spaces SET space_id=NULL,legacy_label=? WHERE vec_table='vec_state_entries'").run(cpu.label);
    expect(v.meaningUsable(db, 'vec_state_entries', q).reason).toBe('space_mismatch');
    expect(v.getEligibleVector(db, 'vec_state_entries', id, q)).toBeNull();
    expect(v.eligibleSpaces(db, 'vec_state_entries', q)).toEqual([]);
    db.query("UPDATE vector_table_spaces SET legacy_label=? WHERE vec_table='vec_state_entries'").run(q.label);
    expect(v.getEligibleVector(db, 'vec_state_entries', id, q)).toEqual(unit());
  });
  test('U3 S4 row 6: competing first stores with different labels have one writer and one durable winner', () => {
    for (const firstCpu of [false, true]) {
      const path = join(createIsolatedTestDir('cp106-label-cas-'), 'vectors.db');
      const { db, v } = fixture(false, path), peer = new Database(path); opened.push(peer);
      expect(loadExtensions(peer).vecLoaded).toBe(true); peer.exec('PRAGMA busy_timeout=1');
      for (const id of [1, 2]) db.query("INSERT INTO state_entries(id,entry_id,type,content,actor_type) VALUES (?,?,'observation','claim','agent')").run(id, `claim:${id}`);
      const input = (cpu: boolean, rowid: number) => ({ table: 'vec_state_entries', rowid, sourceText: 'claim', vector: unit(),
        attribution: { ...ATTR, binding: cpu ? 'cpu/q8' : 'webgpu/fp16' }, path: 'scalar' as const, mode: cpu ? 'cpu_only' as const : 'gpu' as const });
      let concurrent: ReturnType<typeof v.storeVector> | null = null;
      const observed = new Proxy(db, { get(target, property) {
        if (property === 'query') return (sql: string) => {
          if (!concurrent && sql.includes('SELECT space_id,legacy_label FROM vector_table_spaces')) concurrent = v.storeVector(peer, input(!firstCpu, 2));
          return target.query(sql);
        };
        const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
      } });
      expect(v.storeVector(observed, input(firstCpu, 1))).toEqual({ stored: true });
      expect(concurrent as ReturnType<typeof v.storeVector> | null).toEqual({ stored: false, reason: 'vector_write_failed' }); // actual overlapping SQLite writer lock
      expect(v.storeVector(peer, input(!firstCpu, 2))).toEqual({ stored: false, reason: 'space_mismatch' });
      expect(v.tableActiveSpace(db, 'vec_state_entries')).toBe(v.spaceFromAttribution(input(firstCpu, 1).attribution)!.spaceId);
      expect(db.query('SELECT vec_rowid FROM vector_provenance').all()).toEqual([{ vec_rowid: 1 }]);
      expect(db.query('SELECT embedding_status FROM state_entries WHERE id=2').get()).toEqual({ embedding_status: 'pending' });
    }
  });

  for (const change of ['verdict', 'first-active-cas'] as const) test(`direct fetch pins admission and physical bytes to one WAL snapshot: ${change}`, () => {
    const path = join(createIsolatedTestDir('cp106-direct-snapshot-'), 'vectors.db');
    const { db, v, q } = fixture(false, path), id = state(db), cohort = knownLegacy(db, id);
    const different = v.spaceFromAttribution({ ...ATTR, modelArtifactManifest: 'cas winner exact files' })!;
    v.registerVectorSpace(db, different);
    if (change === 'verdict') db.query(`INSERT INTO vector_legacy_verdicts
      VALUES ('vec_state_entries',?,?,'admitted',NULL,'before race',datetime('now'))`).run(cohort, q.spaceId);
    else db.query("UPDATE vector_table_spaces SET space_id=NULL,legacy_label=? WHERE vec_table='vec_state_entries'").run(q.label);
    const writer = new Database(path); opened.push(writer);
    expect(loadExtensions(writer).vecLoaded).toBe(true); writer.exec('PRAGMA busy_timeout=2000');
    let writes = 0;
    const observed = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => {
        // Run the second connection's atomic commit AFTER eligibility was computed,
        // BEFORE the physical SELECT. Distinct bytes discriminate a torn admission.
        if (!writes && sql.includes('AS embedding FROM vec_state_entries')) {
          writes++;
          writer.transaction(() => {
            if (change === 'verdict') writer.query(`UPDATE vector_legacy_verdicts SET verdict='refused'
              WHERE vec_table='vec_state_entries' AND legacy_space_id=? AND space_id=?`).run(cohort, q.spaceId);
            else expect(writer.query(`UPDATE vector_table_spaces SET space_id=?
              WHERE vec_table='vec_state_entries' AND space_id IS NULL`).run(different.spaceId).changes).toBe(1);
            writer.query('DELETE FROM vec_state_entries WHERE rowid=?').run(id);
            writer.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(id, new Uint8Array(unit(0).buffer));
          })();
        }
        return target.query(sql);
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(v.getEligibleVector(observed, 'vec_state_entries', id, q)).toEqual(unit()); // coherent OLD snapshot
    expect(writes).toBe(1); expect(db.inTransaction).toBe(false);
    expect(v.getEligibleVector(db, 'vec_state_entries', id, q)).toBeNull(); // coherent NEW refusal/space
    expect(db.inTransaction).toBe(false); // even an empty/refused fetch releases its own savepoint
    if (change === 'first-active-cas') expect(v.getEligibleVector(db, 'vec_state_entries', id, different)).toEqual(unit(0));
  });

  test('direct fetch owns a read savepoint outside a transaction and preserves the caller transaction inside one', () => {
    const { db, v, q } = fixture(), id = state(db); let physicalReadInTransaction = false;
    const observed = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => {
        if (sql.includes('AS embedding FROM vec_state_entries')) physicalReadInTransaction = target.inTransaction;
        return target.query(sql);
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    db.exec('PRAGMA query_only=ON');
    expect(v.getEligibleVector(observed, 'vec_state_entries', id, q)).toEqual(unit());
    expect(() => db.exec("INSERT INTO project_meta(key,value) VALUES('read-only-probe','must not write')")).toThrow();
    db.exec('PRAGMA query_only=OFF');
    expect(physicalReadInTransaction).toBe(true); expect(db.inTransaction).toBe(false);
    db.exec('BEGIN'); db.exec("INSERT INTO project_meta(key,value) VALUES('direct-fetch-outer-transaction','uncommitted')");
    expect(v.getEligibleVector(observed, 'vec_state_entries', id, q)).toEqual(unit());
    expect(db.inTransaction).toBe(true); db.exec('ROLLBACK');
    expect(db.query("SELECT 1 FROM project_meta WHERE key='direct-fetch-outer-transaction'").get()).toBeNull();
  });

  test('ordinary BLOB store fingerprints independent UTF16 slice and waits for owner atomic publication', () => {
    const { db, v, r, q } = fixture(true);
    expect(r.vectorFamilyPhysicalCount(db, BLOB_FAMILY)).toBe(0);
    expect(v.storeVector(db, { table: BLOB_FAMILY, rowid: 1, sourceText: 'caller fabricated a different input', vector: unit(), attribution: ATTR, path: 'batch' }))
      .toEqual({ stored: false, reason: 'source_changed' });
    expect(blobStore(db)).toEqual({ stored: true });
    expect(v.vectorSourceRow(db, BLOB_FAMILY, 1)?.text).toBe('B exact piece input');
    expect(db.query<{ input_sha256: string }, [string]>('SELECT input_sha256 FROM vector_provenance WHERE vec_table=?').get(BLOB_FAMILY)?.input_sha256)
      .toBe(v.inputFingerprint('B exact piece input'));
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull();
    publish(db);
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toEqual(unit());
    expect(v.meaningUsable(db, BLOB_FAMILY, q)).toEqual({ usable: true, eligible: 1, total: 1 });
    expect(v.vectorFamilyPopulation(db, BLOB_FAMILY, q)).toEqual({ total: 1, eligible: 1, produced: 1, legacy: 0, ineligible: 0 });
    expect(r.vectorFamilyStatusCounts(db, BLOB_FAMILY)).toEqual({ complete: 1 });
    // Not a fabricated per-piece embedding_status column.
    expect(db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('fixture_blob_vectors')").all().map(c => c.name)).not.toContain('embedding_status');
  });

  test('compiled family allowedBindings only restricts the shared mode admission (GPU-only pieces need not admit CPU)', () => {
    const { db, v, r, q } = fixture(true), id = 'cp106_fixture_gpu_only';
    if (!r.vectorFamily(id)) {
      const base = r.vectorFamily(BLOB_FAMILY)!;
      r.registerVectorFamily({ ...base, id, allowedBindings: ['webgpu/fp16'], invalidation: base.invalidation.map(t => {
        const name = `${t.name.replaceAll(BLOB_FAMILY, id)}_gpu`;
        return { ...t, name, sql: t.sql.replace(`CREATE TRIGGER ${t.name}`, `CREATE TRIGGER ${name}`).replaceAll(BLOB_FAMILY, id) };
      }) });
    }
    schema.installProvenanceTriggers(db);
    expect(v.admittedFamilyBindings(id, 'cpu_only')).toEqual([]); expect(v.canStoreInto(db, id, 'cpu_only').allowed).toBe(false);
    expect(v.storeVector(db, { table: id, rowid: 1, sourceText: v.vectorSourceRow(db, id, 1)!.text, vector: unit(),
      attribution: { ...ATTR, binding: 'cpu/q8' }, path: 'scalar', mode: 'cpu_only' })).toEqual({ stored: false, reason: 'binding_not_admitted' });
    expect(v.storeVector(db, { table: id, rowid: 1, sourceText: v.vectorSourceRow(db, id, 1)!.text, vector: unit(), attribution: ATTR, path: 'scalar' }).stored).toBe(true);
    publish(db); expect(v.getEligibleVector(db, id, 1, q)).toEqual(unit());
    expect(v.eligibleSpaces(db, id, v.spaceFromAttribution({ ...ATTR, binding: 'cpu/q8' }), 'cpu_only')).toEqual([]);
  });

  test('CPU and unknown-family refusals preserve caller transaction; CPU-only empty BLOB family is usable', () => {
    const { db, v } = fixture(true); const cpu = { ...ATTR, binding: 'cpu/q8' };
    db.transaction(() => {
      db.exec("UPDATE fixture_vector_sources SET content='persisted caller input' WHERE id=1");
      const sourceText = v.vectorSourceRow(db, BLOB_FAMILY, 1)!.text;
      expect(v.storeVector(db, { table: BLOB_FAMILY, rowid: 1, sourceText, vector: unit(), attribution: cpu, path: 'scalar' }))
        .toEqual({ stored: false, reason: 'binding_not_admitted' });
    })();
    expect(db.query<{ content: string }, []>('SELECT content FROM fixture_vector_sources').get()?.content).toBe('persisted caller input');
    expect(v.storeVector(db, { table: 'unregistered_family', rowid: 1, sourceText: '', vector: unit(), attribution: ATTR, path: 'scalar' }).stored).toBe(false);
    expect(v.eligibleSpaces(db, 'unregistered_family', v.spaceFromAttribution(ATTR))).toEqual([]);
    expect(v.canStoreInto(db, 'unregistered_family').allowed).toBe(false);
    expect(v.storeVector(db, { table: BLOB_FAMILY, rowid: 1, sourceText: v.vectorSourceRow(db, BLOB_FAMILY, 1)!.text,
      vector: unit(), attribution: cpu, path: 'scalar', mode: 'cpu_only' }).stored).toBe(true);
    publish(db);
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, v.spaceFromAttribution(cpu), 'cpu_only')).toEqual(unit());
  });

  test('source, owner-status, physical and binding writes invalidate; identical source text is a confusable control', () => {
    const { db, v, q } = fixture(true);
    const restore = () => { expect(blobStore(db).stored).toBe(true); publish(db); expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).not.toBeNull(); };
    restore(); db.exec('UPDATE fixture_vector_sources SET content=content');
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).not.toBeNull();
    for (const sql of ["UPDATE fixture_vector_sources SET content=content||' changed'", "UPDATE fixture_vector_sets SET state='retry'",
      'UPDATE fixture_blob_vectors SET embedding=embedding', "UPDATE fixture_blob_vectors SET execution_binding='cpu/q8'",
      'UPDATE fixture_blob_vectors SET start_unit=4']) {
      db.exec(sql); expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull(); restore();
    }
    db.exec('DELETE FROM fixture_vector_sources');
    expect(db.query('SELECT 1 FROM vector_provenance WHERE vec_table=?').get(BLOB_FAMILY)).toBeNull();
  });

  test('fresh current-parent/generation predicate defeats stale cached bytes even with unchanged provenance', () => {
    const { db, v, q } = fixture(true); expect(blobStore(db).stored).toBe(true); publish(db);
    const cached = v.getEligibleVector(db, BLOB_FAMILY, 1, q)!;
    // Missing invalidator simulates untrusted old state; read defense must work independently.
    db.exec('DROP TRIGGER vp_fixture_source');
    for (const update of ['version=2', "nonce='new-family'"]) {
      db.exec(`UPDATE fixture_vector_sources SET ${update}`);
      expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull();
      expect(cached).toEqual(unit()); // cached bytes are not continuing admission
      db.exec("UPDATE fixture_vector_sources SET version=1,nonce='fixture-nonce'");
      expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toEqual(unit());
    }
    expect(schema.installProvenanceTriggers(db)).toContain(BLOB_FAMILY);
    expect(schema.missingProvenanceTriggers(db)).toEqual([]);
  });

  test('BLOB independent physical binding guard cannot be laundered by admitted sentinel provenance', () => {
    const { db, v, q } = fixture(true); expect(blobStore(db).stored).toBe(true); publish(db);
    const old = db.query<any, [string]>('SELECT * FROM vector_provenance WHERE vec_table=?').get(BLOB_FAMILY);
    db.exec("UPDATE fixture_blob_vectors SET execution_binding='cpu/q8'");
    db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,basis)
      VALUES (?,1,'legacy-unknown@legacy','webgpu/fp16','legacy')`).run(BLOB_FAMILY);
    db.query(`INSERT INTO vector_legacy_verdicts VALUES (?,'legacy-unknown@legacy',?,'admitted',NULL,'contrary fixture',datetime('now'))`).run(BLOB_FAMILY, q.spaceId);
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull();
    db.exec("UPDATE fixture_blob_vectors SET execution_binding='webgpu/fp16'");
    db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES (?,?,?,?,?,?,?)`).run(BLOB_FAMILY, 1, old.space_id, old.execution_binding, old.embedding_path, old.input_sha256, old.basis);
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toEqual(unit());
  });

  test('reset/drop/reused-rowid cleanup removes ghost provenance and retains the declared space', () => {
    const { db, r, v, q } = fixture(true); expect(blobStore(db).stored).toBe(true); publish(db);
    db.transaction(() => { r.clearVectorFamilyProvenance(db, BLOB_FAMILY); db.exec('DROP TABLE fixture_blob_vectors');
      db.exec('CREATE TABLE fixture_blob_vectors(id INTEGER PRIMARY KEY,set_id INTEGER,start_unit INTEGER,end_unit INTEGER,embedding BLOB,execution_binding TEXT)');
      schema.installProvenanceTriggers(db); db.query('INSERT INTO fixture_blob_vectors VALUES(1,1,3,22,?,?)').run(new Uint8Array(unit().buffer), 'webgpu/fp16'); })();
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull();
    expect(v.tableActiveSpace(db, BLOB_FAMILY)).toBe(q.spaceId);
    expect(blobStore(db).stored).toBe(true); expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toEqual(unit());
    db.exec('DELETE FROM fixture_blob_vectors');
    db.query('INSERT INTO fixture_blob_vectors VALUES(1,1,3,22,?,?)').run(new Uint8Array(unit().buffer), 'webgpu/fp16');
    expect(v.getEligibleVector(db, BLOB_FAMILY, 1, q)).toBeNull();
  });

  test('known foreign labels and per-row bindings defeat contrary verdicts before native k; unknown unlabelled control can be admitted', () => {
    const { db, v, q } = fixture(); const target = state(db, 0.8), foreign = state(db, 1);
    const cpu = v.legacySpaceForBinding('cpu/q8')!; v.registerVectorSpace(db, cpu);
    const verdict = (cohort: string) => db.query(`INSERT INTO vector_legacy_verdicts VALUES ('vec_state_entries',?,?,'admitted',NULL,'contrary',datetime('now'))
      ON CONFLICT DO NOTHING`).run(cohort, q.spaceId);
    const cut = () => { const ids = v.eligibleRowidsSql(db, 'vec_state_entries', q); return db.query<any, any[]>(`SELECT rowid FROM vec_state_entries
      WHERE content_embedding MATCH ? AND k=1 AND rowid IN (${ids.sql})`).get(new Uint8Array(unit().buffer), ...ids.params).rowid; };
    db.query("UPDATE vector_provenance SET space_id=?,basis='legacy' WHERE vec_rowid=?").run(cpu.spaceId, foreign); verdict(cpu.spaceId);
    expect(v.eligibleSpaces(db, 'vec_state_entries', q)).not.toContain(cpu.spaceId); expect(cut()).toBe(target);
    db.query("UPDATE vector_provenance SET space_id='legacy-unknown@legacy',execution_binding='cpu/q8' WHERE vec_rowid=?").run(foreign); verdict('legacy-unknown@legacy');
    expect(cut()).toBe(target); expect(v.getEligibleVector(db, 'vec_state_entries', foreign, q)).toBeNull();
    db.query('UPDATE vector_provenance SET execution_binding=NULL WHERE vec_rowid=?').run(foreign);
    expect(cut()).toBe(foreign); expect(v.getEligibleVector(db, 'vec_state_entries', foreign, q)).toEqual(unit());
  });

  test('initial native three-family stores/read/status invalidation survive generic dispatch', () => {
    const { db, v, q } = fixture();
    const id = state(db); expect(v.getEligibleVector(db, 'vec_state_entries', id, q)).toEqual(unit());
    db.exec("INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'fixture.md','h',0,1)");
    db.exec("INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content) VALUES(1,'s','h',0,'file input')");
    db.exec("INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash) VALUES('s',0,'user','h')");
    db.exec("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(1,'s','m',0,'session input')");
    for (const [table, source, text] of [['vec_project_files', 'project_files', 'file input'], ['vec_session_messages', 'session_message_embeddings', 'session input']]) {
      expect(v.storeVector(db, { table, rowid: 1, sourceText: text, vector: unit(), attribution: ATTR, path: 'scalar' }).stored).toBe(true);
      expect(v.getEligibleVector(db, table, 1, q)).toEqual(unit());
      db.exec(`UPDATE ${source} SET embedding_status=embedding_status`);
      expect(v.getEligibleVector(db, table, 1, q)).toBeNull();
    }
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
