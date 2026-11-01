/** CP-stm-108 stream K / ISC 14406: nomic status changes are not state/file text changes.
 * Session text is in FTS, so its pending signal remains necessary. All fixtures are disposable. */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { applyVecSchema, installProvenanceTriggers } from '../../src/core/schema.js';
import { installSpaceFamilyTriggers } from '../../src/embedding/space-families.js';
import { familyIntegrityGate } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { seedReadyFiles, seedSession } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, longText, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const hasProvenance = (db: Database, table: string, id: number) =>
  !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id);
const fill = (db: Database) => { const provider = fake8b(); return drainSpaceFamilies(db, provider, { owner: 'K', resolver: resolverFor(provider) }); };

for (const consumer of ['state', 'files'] as const) {
  test(`${consumer}: nomic pending keeps the 8B vectors/pieces; actual text changes still invalidate`, async () => {
    const db = fresh(), set = arrange(db, consumer, 'active');
    const id = consumer === 'state' ? addEntry(db, longText('independent family')) : seedReadyFiles(db, ['independent file'])[0]!;
    await fill(db);
    const vectors = db.query(`SELECT * FROM ${set.lead}`).all();
    const pieces = set.pieces ? db.query(`SELECT * FROM ${set.pieces}`).all() : [];
    expect(vectors).toHaveLength(1);
    if (set.pieces) expect(pieces).toHaveLength(1);
    for (const initial of ['complete', 'pending']) {
      db.query(`UPDATE ${set.sourceTable} SET embedding_status=? WHERE id=?`).run(initial, id);
      db.query(`UPDATE ${set.sourceTable} SET embedding_status='pending' WHERE id=?`).run(id);
      expect(hasProvenance(db, set.lead, id)).toBe(true);
      expect(db.query(`SELECT * FROM ${set.lead}`).all()).toEqual(vectors);
      if (set.pieces) expect(db.query(`SELECT * FROM ${set.pieces}`).all()).toEqual(pieces);
    }
    // Same writer and row, opposite result: text is the state/files invalidation signal.
    const text = consumer === 'state' ? 'content' : 'chunk_content';
    db.query(`UPDATE ${set.sourceTable} SET ${text}=${text}||' changed' WHERE id=?`).run(id);
    expect(hasProvenance(db, set.lead, id)).toBe(false);
    if (set.pieces) expect(db.query(`SELECT * FROM ${set.pieces}`).all()).toEqual([]);
  });

  for (const route of ['set installer', 'provenance repair', 'startup'] as const) test(`${consumer}: ${route} removes an older pending trigger without withholding`, () => {
    const db = fresh(), set = arrange(db, consumer, 'active'), name = `vp_${set.lead}_status`;
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(`CREATE TRIGGER ${name} AFTER UPDATE OF embedding_status ON ${set.sourceTable}
      WHEN NEW.embedding_status='pending' BEGIN DELETE FROM vector_provenance WHERE vec_table='${set.lead}' AND vec_rowid=NEW.id; END`);
    if (route === 'set installer') installSpaceFamilyTriggers(db, set);
    else if (route === 'provenance repair') installProvenanceTriggers(db);
    else { prepareVectorRecoveryStartup(db); applyVecSchema(db); }
    expect(db.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)).toBeNull();
    expect(familyIntegrityGate(db, set.lead)).toBeNull();
    // The gate still rejects a genuinely missing content trigger, rather than accepting every family.
    db.exec(`DROP TRIGGER vp_${set.lead}_content`);
    expect(familyIntegrityGate(db, set.lead)).toBe('checking');
    installSpaceFamilyTriggers(db, set);
    expect(familyIntegrityGate(db, set.lead)).toBeNull();
  });
}

test('sessions: pending still invalidates the 8B family when FTS text changes without a metadata hash change', async () => {
  const db = fresh(), set = arrange(db, 'sessions', 'active');
  const id = seedSession(db, 'session text before edit');
  await fill(db);
  expect(hasProvenance(db, set.lead, id)).toBe(true);
  db.query('UPDATE session_content_fts SET content=? WHERE rowid=?').run('session text after edit', id);
  expect(hasProvenance(db, set.lead, id)).toBe(true); // FTS itself has no ordinary-table trigger.
  db.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(id);
  expect(hasProvenance(db, set.lead, id)).toBe(false);
  expect(set8b('sessions').triggers).toContain(`vp_${set.lead}_status`);
  expect(familyIntegrityGate(db, set.lead)).toBeNull();
});
