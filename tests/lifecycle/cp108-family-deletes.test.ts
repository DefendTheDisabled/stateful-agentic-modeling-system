/** CP-stm-108: a deleted source row's vectors leave every per-space family of its consumer, as nomic's do (CP-111's
 * FileSourceFamilyOps seam for files; deleteSessionIndexRow and the reused-id clear for sessions). Without this, the
 * physical vec0 rows stay as orphans: never eligible (the delete trigger removed provenance), but disk and scan cost
 * that grows with every edit until purge. Found by the G-ROLLBACK cross-build harness. */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { cleanupFileSourceFamilies, removeIndexedFile } from '../../src/files/indexer.js';
import { deleteSessionIndexRow } from '../../src/session/session-embeddings.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { seedReadyFiles, seedSession } from '../fixtures/cp106-writer-fixture.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const n = (db: Database, sql: string, ...args: (string | number)[]) => db.query<{ n: number }, (string | number)[]>(sql).get(...args)!.n;
const physical = (db: Database, table: string, id: number) => n(db, `SELECT count(*) AS n FROM ${table} WHERE rowid=?`, id);
const prov = (db: Database, table: string, id: number) => n(db, 'SELECT count(*) AS n FROM vector_provenance WHERE vec_table=? AND vec_rowid=?', table, id);

test('files: removing an indexed file removes its chunks\' 8B vectors; cleanup sweeps per-space orphans and keeps live vectors', async () => {
  const db = fresh();
  const [keep, gone] = seedReadyFiles(db, ['kept file text', 'removed file text']);
  const { lead } = arrange(db, 'files', 'active');
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'deletes', resolver: resolverFor(provider), consumers: ['files'] });
  expect([physical(db, lead, keep!), physical(db, lead, gone!)]).toEqual([1, 1]);
  removeIndexedFile(db, 'writer-1.md');
  expect(n(db, 'SELECT count(*) AS n FROM project_files WHERE id=?', gone!)).toBe(0);
  expect([physical(db, lead, gone!), prov(db, lead, gone!)]).toEqual([0, 0]);
  expect([physical(db, lead, keep!), prov(db, lead, keep!)]).toEqual([1, 1]); // control: the other file keeps its vector
  // An orphan left by a writer outside these paths (for example an older build): swept; live rows kept.
  db.query(`INSERT INTO ${lead}(rowid, chunk_embedding) VALUES (?, ?)`).run(9999, fakeVector('orphan'));
  expect(cleanupFileSourceFamilies(db).removed).toBeGreaterThanOrEqual(1);
  expect(physical(db, lead, 9999)).toBe(0);
  expect([physical(db, lead, keep!), prov(db, lead, keep!)]).toEqual([1, 1]);
});

test('sessions: deleting a session index row removes its 8B vector and provenance; other rows keep theirs', async () => {
  const db = fresh();
  const a = seedSession(db, 'session row kept', 0, 'ses_cp108_deletes');
  const b = seedSession(db, 'session row deleted', 1, 'ses_cp108_deletes');
  const { lead } = arrange(db, 'sessions', 'active');
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'deletes', resolver: resolverFor(provider), consumers: ['sessions'] });
  expect([physical(db, lead, a), physical(db, lead, b)]).toEqual([1, 1]);
  db.transaction(() => deleteSessionIndexRow(db, b, true))();
  expect([physical(db, lead, b), prov(db, lead, b)]).toEqual([0, 0]);
  expect([physical(db, lead, a), prov(db, lead, a)]).toEqual([1, 1]);
});
