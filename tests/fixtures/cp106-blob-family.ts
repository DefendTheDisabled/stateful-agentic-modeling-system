/** Demonstrative compiled ordinary-BLOB enrollment, deliberately not CP-101/105 piece code. */
import type { Database } from 'bun:sqlite';
import type * as Registry from '../../src/embedding/vector-family.js';

export const BLOB_FAMILY = 'cp106_fixture_blobs';
const storage = { kind: 'blob', table: 'fixture_blob_vectors', rowid: 'id', vector: 'embedding', binding: 'execution_binding' } as const;
const parentJoin = `FROM fixture_blob_vectors b JOIN fixture_vector_sets s ON s.id=b.set_id
  JOIN fixture_vector_sources e ON e.id=s.source_id`;
const current = 's.entry_version=e.version AND s.nonce=e.nonce AND s.chunker=1';

export function enrollBlobFixture(registry: typeof Registry): void {
  if (registry.vectorFamily(BLOB_FAMILY)) return;
  registry.registerVectorFamily({
    id: BLOB_FAMILY, storage,
    sourceTables: ['fixture_blob_vectors', 'fixture_vector_sets', 'fixture_vector_sources'],
    sourceRowidsSql: `SELECT b.id AS rowid,CASE WHEN s.state='embedded' THEN 'complete' ELSE 'pending' END AS status ${parentJoin}`,
    statusCountsSql: `SELECT CASE WHEN s.state='embedded' THEN 'complete' ELSE 'pending' END AS status,count(*) AS count
      ${parentJoin} GROUP BY status`,
    currentRowidsSql: `SELECT b.id AS rowid ${parentJoin} WHERE ${current} AND s.state='embedded'
      AND s.chunk_count=(SELECT count(*) FROM fixture_blob_vectors siblings WHERE siblings.set_id=s.id)`,
    readSource(db, rowid) {
      const row = db.query<{ text: string; a: number; z: number; current: number; state: string }, [number]>(`
        SELECT e.content AS text,b.start_unit AS a,b.end_unit AS z,(${current}) AS current,s.state
        ${parentJoin} WHERE b.id=?`).get(rowid);
      return row ? { text: row.text.slice(row.a, row.z), current: !!row.current,
        retired: false, status: row.state === 'embedded' ? 'complete' : 'pending' } : null;
    },
    markComplete() { /* the owner publishes the entire set atomically, after all stores */ },
    writeVector(db, rowid, bytes, binding) {
      if (!db.query('UPDATE fixture_blob_vectors SET embedding=?,execution_binding=? WHERE id=?').run(bytes, binding, rowid).changes) {
        throw new Error('fixture physical row gone');
      }
    },
    markPending(db, rowid) {
      db.query("UPDATE fixture_vector_sets SET state='retry' WHERE id=(SELECT set_id FROM fixture_blob_vectors WHERE id=?)").run(rowid);
    },
    deleteVector(db, rowid) { db.query('DELETE FROM fixture_blob_vectors WHERE id=?').run(rowid); },
    invalidation: [
      ...registry.blobVectorInvalidation(BLOB_FAMILY, storage),
      { name: 'vp_fixture_source', sourceTable: 'fixture_vector_sources', sql: `CREATE TRIGGER vp_fixture_source
        AFTER UPDATE OF content,version,nonce ON fixture_vector_sources
        WHEN OLD.content IS NOT NEW.content OR OLD.version IS NOT NEW.version OR OLD.nonce IS NOT NEW.nonce
        BEGIN DELETE FROM vector_provenance WHERE vec_table='${BLOB_FAMILY}' AND vec_rowid IN
          (SELECT b.id ${parentJoin} WHERE e.id=NEW.id); END` },
      { name: 'vp_fixture_parent', sourceTable: 'fixture_vector_sets', sql: `CREATE TRIGGER vp_fixture_parent
        AFTER UPDATE ON fixture_vector_sets WHEN NEW.state!='embedded' OR OLD.entry_version IS NOT NEW.entry_version
          OR OLD.nonce IS NOT NEW.nonce OR OLD.chunker IS NOT NEW.chunker OR OLD.chunk_count IS NOT NEW.chunk_count
        BEGIN DELETE FROM vector_provenance WHERE vec_table='${BLOB_FAMILY}' AND vec_rowid IN
          (SELECT id FROM fixture_blob_vectors WHERE set_id=NEW.id); END` },
      { name: 'vp_fixture_set_delete', sourceTable: 'fixture_vector_sets', sql: `CREATE TRIGGER vp_fixture_set_delete
        AFTER DELETE ON fixture_vector_sets BEGIN DELETE FROM vector_provenance WHERE vec_table='${BLOB_FAMILY}'
        AND vec_rowid IN (SELECT id FROM fixture_blob_vectors WHERE set_id=OLD.id); END` },
      { name: 'vp_fixture_source_delete', sourceTable: 'fixture_vector_sources', sql: `CREATE TRIGGER vp_fixture_source_delete
        AFTER DELETE ON fixture_vector_sources BEGIN DELETE FROM vector_provenance WHERE vec_table='${BLOB_FAMILY}'
        AND vec_rowid IN (SELECT b.id FROM fixture_blob_vectors b JOIN fixture_vector_sets s ON s.id=b.set_id WHERE s.source_id=OLD.id); END` },
      { name: 'vp_fixture_slice', sourceTable: 'fixture_blob_vectors', sql: `CREATE TRIGGER vp_fixture_slice
        AFTER UPDATE OF set_id,start_unit,end_unit ON fixture_blob_vectors BEGIN DELETE FROM vector_provenance
        WHERE vec_table='${BLOB_FAMILY}' AND vec_rowid=NEW.id; END` },
    ],
  });
}

export function createBlobFixture(db: Database): void {
  db.exec(`CREATE TABLE fixture_vector_sources(id INTEGER PRIMARY KEY,content TEXT NOT NULL,version INTEGER NOT NULL,nonce TEXT NOT NULL);
    CREATE TABLE fixture_vector_sets(id INTEGER PRIMARY KEY,source_id INTEGER,entry_version INTEGER,nonce TEXT,chunker INTEGER,state TEXT,chunk_count INTEGER);
    CREATE TABLE fixture_blob_vectors(id INTEGER PRIMARY KEY,set_id INTEGER,start_unit INTEGER,end_unit INTEGER,embedding BLOB,execution_binding TEXT);
    INSERT INTO fixture_vector_sources VALUES(1,'A😀B exact piece input',1,'fixture-nonce');
    INSERT INTO fixture_vector_sets VALUES(1,1,1,'fixture-nonce',1,'retry',1);
    INSERT INTO fixture_blob_vectors VALUES(1,1,3,22,NULL,NULL);`);
}
