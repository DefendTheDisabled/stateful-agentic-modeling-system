import { expect, test } from 'bun:test';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { arrange, fake8b, migratedDb, resolverFor } from '../fixtures/cp108-families.js';
import { seedSession } from '../fixtures/cp106-writer-fixture.js';

async function fixture(role: 'active' | 'target' | 'retained' | 'parked', orphanCount = 1) {
  const db = migratedDb();
  const keep = seedSession(db, 'current source survives maintenance', 0, 'ses_keep');
  const gones = Array.from({ length: orphanCount }, (_, i) => seedSession(db, 'old physical vector lost its source', 0, `ses_gone_${i}`));
  const gone = gones[0]!;
  const withheld = seedSession(db, 'source exists but ownership is withheld', 0, 'ses_withheld');
  const family = arrange(db, 'sessions', role === 'parked' ? 'target' : role), eight = fake8b();
  await drainSpaceFamilies(db, eight, { owner: 'orphan-fixture', resolver: resolverFor(eight) });
  // Simulate an older writer/rebuild leaving both the physical vector and its provenance.
  db.exec(`DROP TRIGGER vp_${family.lead}_delete`);
  for (const id of gones) {
    db.query('DELETE FROM session_message_embeddings WHERE id=?').run(id);
    db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,state,retry_after) VALUES (?,?,'waiting',0)").run(family.lead, id);
  }
  db.query("UPDATE session_index_directories SET directory_key=NULL WHERE session_id='ses_withheld'").run();
  if (role === 'parked') db.query("UPDATE vector_consumers SET parked_at=datetime('now') WHERE consumer='sessions'").run();
  const physical = (id: number) => !!db.query(`SELECT 1 FROM ${family.lead} WHERE rowid=?`).get(id);
  const provenance = (id: number) => !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(family.lead, id);
  return { db, family, keep, gone, gones, withheld, physical, provenance };
}

test('maintenance deletes at most 32 of 40 orphans, records eight remaining, then drains the rest next run', async () => {
  const f = await fixture('active', 40);
  try {
    const source = JSON.stringify(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all());
    const text = JSON.stringify(f.db.query('SELECT rowid,content FROM session_content_fts ORDER BY rowid').all());
    const first = await runProgrammaticMaintenance(f.db, 20, { vecAvailable: true, budgetMs: 10_000 });
    expect(f.gones.filter(f.physical)).toHaveLength(8); // 404761a1 deletes all 40 in one run
    expect(f.gones.filter(f.provenance)).toHaveLength(8);
    expect(f.db.query('SELECT count(*) AS n FROM vector_family_work WHERE vec_table=?').get(f.family.lead)).toEqual({ n: 8 });
    expect(first.tasks_run).toContain('session_family_orphan_cleanup:32:remaining=8');
    const second = await runProgrammaticMaintenance(f.db, 40, { vecAvailable: true, budgetMs: 10_000 });
    expect(f.gones.filter(f.physical)).toHaveLength(0);
    expect(f.gones.filter(f.provenance)).toHaveLength(0);
    expect(f.db.query('SELECT count(*) AS n FROM vector_family_work WHERE vec_table=?').get(f.family.lead)).toEqual({ n: 0 });
    expect(second.tasks_run).toContain('session_family_orphan_cleanup:8:remaining=0');
    expect([f.physical(f.keep), f.provenance(f.keep), f.physical(f.withheld), f.provenance(f.withheld)]).toEqual([true, true, true, true]);
    expect(JSON.stringify(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all())).toBe(source);
    expect(JSON.stringify(f.db.query('SELECT rowid,content FROM session_content_fts ORDER BY rowid').all())).toBe(text);
    const saved = JSON.parse((f.db.query("SELECT value FROM project_meta WHERE key='last_maintenance_result'").get() as { value: string }).value);
    expect(saved.tasks_run).toContain('session_family_orphan_cleanup:8:remaining=0');
  } finally { f.db.close(); }
});

for (const role of ['active', 'target', 'retained', 'parked'] as const) test(`maintenance removes ${role} session-family physical orphans and provenance, not withheld sources`, async () => {
  const f = await fixture(role);
  try {
    expect([f.physical(f.gone), f.provenance(f.gone)]).toEqual([true, true]);
    const source = JSON.stringify(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all());
    const text = JSON.stringify(f.db.query('SELECT rowid,content FROM session_content_fts ORDER BY rowid').all());
    const result = await runProgrammaticMaintenance(f.db, 20, { vecAvailable: true, budgetMs: 10_000 });
    expect(f.physical(f.gone)).toBe(false); // base: maintenance never calls the sessions arm
    expect(f.provenance(f.gone)).toBe(false);
    expect(f.db.query('SELECT 1 FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').get(f.family.lead, f.gone)).toBeNull();
    expect([f.physical(f.keep), f.provenance(f.keep), f.physical(f.withheld), f.provenance(f.withheld)]).toEqual([true, true, true, true]);
    expect(JSON.stringify(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all())).toBe(source);
    expect(JSON.stringify(f.db.query('SELECT rowid,content FROM session_content_fts ORDER BY rowid').all())).toBe(text);
    expect(result.tasks_run).toContain('session_family_orphan_cleanup:1:remaining=0');
    expect((await runProgrammaticMaintenance(f.db, 40, { vecAvailable: true, budgetMs: 10_000 })).tasks_run)
      .toContain('session_family_orphan_cleanup:0:remaining=0');
  } finally { f.db.close(); }
});

test('maintenance skips the physical session-family scan without sqlite-vec or once its budget is spent', async () => {
  const f = await fixture('active');
  try {
    await runProgrammaticMaintenance(f.db, 20, { vecAvailable: false, budgetMs: 10_000 });
    expect(f.physical(f.gone)).toBe(true);
    const result = await runProgrammaticMaintenance(f.db, 40, { vecAvailable: true, budgetMs: 0 });
    expect(f.physical(f.gone)).toBe(true);
    expect(result.tasks_skipped).toContain('session_family_orphan_cleanup');
  } finally { f.db.close(); }
});

test('a provenance-delete failure rolls the orphan vector deletion back too', async () => {
  const f = await fixture('active');
  const query = f.db.query.bind(f.db);
  try {
    f.db.query = ((sql: string) => {
      if (sql.startsWith('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?')) throw new Error('injected provenance deletion failure');
      return query(sql);
    }) as typeof f.db.query;
    const result = await runProgrammaticMaintenance(f.db, 20, { vecAvailable: true, budgetMs: 10_000 });
    expect(result.tasks_run).toContain('session_family_orphan_cleanup:error');
    expect([f.physical(f.gone), f.provenance(f.gone)]).toEqual([true, true]);
  } finally { f.db.query = query; f.db.close(); }
});
