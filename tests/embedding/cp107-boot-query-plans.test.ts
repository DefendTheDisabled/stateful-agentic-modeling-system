import { expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { arrange, migratedDb } from '../fixtures/cp108-families.js';
import { ensureBootIndexes } from '../../src/core/boot-indexes.js';
import { FILE_VALID_SPAN_SQL } from '../../src/core/file-layout-schema.js';
import { vectorFamily } from '../../src/embedding/vector-family.js';
import { familyPendingCount, FAMILY_CLAIM_EXPIRY_MS, maintainedFamilies } from '../../src/lifecycle/space-migration.js';
import { spaceFamilyOrphans } from '../../src/embedding/space-families.js';
import { FileScope } from '../../src/files/scope.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../src/files/source-state.js';
import { cleanupFileSourceFamilies } from '../../src/files/indexer.js';
import { cleanupSessionFamilyOrphans } from '../../src/lifecycle/maintenance.js';

function fileRows(db: Database, ids: readonly (number | bigint)[]) {
  db.exec("INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size,chunk_count,index_status) VALUES(1,'kept.md','h',1,32,3,'indexed')");
  const insert = db.prepare(`INSERT INTO project_files(id,file_id,section_key,section_hash,chunk_index,chunk_content,
    source_start_utf16,source_end_utf16) VALUES(?,1,?,'h',?,'kept',?,?)`);
  ids.forEach((id, i) => insert.run(id, `s${i}`, i, i * 4, i * 4 + 4));
}

test('A2 covering span index answers the full family count and next-page projection; old order index remains', () => {
  const db = migratedDb();
  try {
    const set = arrange(db, 'files', 'active');
    const scope = new FileScope({ ...CONFIG_DEFAULTS, file_include_patterns: [] });
    const producer = attachFileProducer(db, scope, { startup: true });
    fileRows(db, [1, 2, 3]);
    db.prepare('UPDATE project_file_manifest SET layout_version=2,scope_generation=?,source_revision=source_revision+1 WHERE id=1')
      .run(producer.scope_generation);
    publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {}, selected_files: 1 });
    expect(publishFileSourceReady(db, producer)).toBeTrue();
    const family = maintainedFamilies(db).find(family => family.set.lead === set.lead)!;
    const now = Date.now();
    const sql: string[] = [];
    const query = db.query;
    (db as any).query = function (text: string) { sql.push(text); return query.call(this, text); };
    const before = familyPendingCount(db, family, now);
    (db as any).query = query;
    expect(before).toBe(3);
    const countSql = sql.find(text => text.startsWith('SELECT count(*) AS n FROM (SELECT id AS rowid FROM project_files'))!;
    expect(countSql).toBeTruthy();
    const params = { $now: now, $expired: now - FAMILY_CLAIM_EXPIRY_MS, $after: 0 };
    // The exact non-explicit-row branch of nextItems (space-migration.ts:519-522), using its real descriptor.
    const current = vectorFamily(set.lead)!.currentRowidsSql;
    const nextSql = `SELECT c.rowid AS id FROM (${current}) c WHERE c.rowid > $after
      AND NOT EXISTS (SELECT 1 FROM vector_provenance p WHERE p.vec_table='${set.lead}' AND p.vec_rowid=c.rowid)
      AND NOT EXISTS (SELECT 1 FROM vector_family_work w WHERE w.vec_table='${set.lead}' AND w.vec_rowid=c.rowid
        AND (w.state='unembeddable' OR (w.state='waiting' AND w.retry_after > $now)
          OR (w.state='claimed' AND w.claimed_at > $expired))) ORDER BY c.rowid LIMIT 64`;
    const idsBefore = db.query(nextSql).all(params);
    const plan = (text: string) => db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(params)
      .map(row => (row as { detail: string }).detail).join(' / ');
    expect(plan(countSql)).not.toContain('idx_files_span_cover');
    expect(plan(nextSql)).not.toContain('idx_files_span_cover');
    expect(ensureBootIndexes(db).every(result => result.status !== 'deferred')).toBeTrue();
    expect(plan(countSql)).toContain('USING COVERING INDEX idx_files_span_cover');
    expect(plan(nextSql)).toContain('USING COVERING INDEX idx_files_span_cover');
    expect(familyPendingCount(db, family, now)).toBe(before);
    expect(db.query(nextSql).all(params)).toEqual(idsBefore);
    expect(db.query("SELECT 1 present FROM sqlite_master WHERE name='idx_files_source_order'").get()).toEqual({ present: 1 });
    expect([...new Set(FILE_VALID_SPAN_SQL.match(/source_\w+/g))].sort()).toEqual(['source_end_utf16', 'source_start_utf16']);
  } finally { db.close(); }
});

for (const consumer of ['files', 'sessions'] as const) {
  test(`A3 ${consumer}: empty, no-orphan and orphan lists retain exact integer identity through deletion`, () => {
    for (const kind of ['ordinary', 'large', 'rounding-neighbour'] as const) {
      const db = migratedDb();
      try {
        const set = arrange(db, consumer, 'active');
        const table = consumer === 'files' ? 'project_files' : 'session_message_embeddings';
        const sourceIds = `SELECT id+0 FROM ${table}`;
        expect(spaceFamilyOrphans(db, consumer, sourceIds).get(set.lead)).toEqual([]);
        const large = kind !== 'ordinary';
        const keep = kind === 'rounding-neighbour' ? 9_007_199_254_740_992n : large ? 9_007_199_254_740_993n : 7;
        const orphan = kind === 'rounding-neighbour' ? 9_007_199_254_740_993n : large ? 9_007_199_254_740_992n : 8;
        const high = large ? 9_223_372_036_854_775_807n : 9;
        if (consumer === 'files') fileRows(db, [keep]);
        else db.prepare(`INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash)
          VALUES(?,'s',1,'user','h')`).run(keep);
        const vector = new Float32Array(set.space.dimensions); vector[0] = 1;
        const insert = db.prepare(`INSERT INTO ${set.lead}(rowid,${set.vectorColumn}) VALUES(?,?)`);
        insert.run(keep, vector);
        const legacy = consumer === 'files' ? db.prepare('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES(?,?)') : null;
        const legacyVector = new Float32Array(768); legacyVector[0] = 1;
        legacy?.run(keep, legacyVector);
        expect(spaceFamilyOrphans(db, consumer, sourceIds).get(set.lead)).toEqual([]);
        insert.run(orphan, vector); insert.run(high, vector);
        legacy?.run(orphan, legacyVector); legacy?.run(high, legacyVector);
        const exact = (query: string) => (db.query(query) as any).safeIntegers(true).all()
          .map((row: { id: bigint }) => String(row.id)).sort();
        const old = `SELECT rowid AS id FROM ${set.lead} WHERE rowid NOT IN (SELECT id FROM ${table})`;
        const list = `SELECT rowid AS id FROM ${set.lead} WHERE rowid NOT IN (${sourceIds})`;
        expect(exact(list)).toEqual(exact(old));
        expect(spaceFamilyOrphans(db, consumer, sourceIds).get(set.lead)!.map(String).sort()).toEqual([String(orphan), String(high)].sort());
        if (consumer === 'files') expect(cleanupFileSourceFamilies(db).pending).toBeFalse();
        else expect(cleanupSessionFamilyOrphans(db)).toEqual({ removed: 2, remaining: 0 });
        expect(exact(`SELECT rowid AS id FROM ${set.lead}`)).toEqual([String(keep)]);
        if (legacy) expect(exact('SELECT rowid AS id FROM vec_project_files')).toEqual([String(keep)]);
        expect(db.query(`SELECT CAST(id AS TEXT) id FROM ${table}`).get()).toEqual({ id: String(keep) });
        expect(spaceFamilyOrphans(db, consumer, sourceIds).get(set.lead)).toEqual([]);
      } finally { db.close(); }
    }
  });
}
