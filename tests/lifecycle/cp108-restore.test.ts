/** CP-stm-108 G-RESTORE (8.11, C16, 2.5.5) and the integrity-gate controls, fake-provider arms on the new build:
 * a backup taken after purge; a restore onto a computer that cannot serve the 8B; a failed individual strip; a trigger
 * dropped by hand through to its release; a newer repair made between the audit's inspection and its deletion. The
 * backup taken while switched with a filling target is in cp108-space-switch.test.ts; Build N's backup and restore of
 * a switched copy is the cross-build harness's arm E. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { loadExtensions } from '../../src/core/database.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema, ensureIndexTables } from '../../src/core/schema.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { familyIntegrityGate, meaningUsable, NOMIC_GPU_SPACE_LABEL, storeVector } from '../../src/embedding/vector-space.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { getDefaultBackupConfig, performBackup } from '../../src/lifecycle/backup.js';
import { prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, markLegacySourcesPending, normalizeBackupSpaceFamilies, pinSpace, reconcileVectorConsumers,
  spaceSwitchStatus, sweepPieceSets, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { auditVectorCurrency } from '../../src/lifecycle/vector-currency.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { GPU_ATTR, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, fake8b, fakeVector, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { spaceFromAttribution, QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';

const opened: Database[] = [];
const dirs: string[] = [];
beforeEach(() => {
  __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});
const fresh = (path = ':memory:') => { const db = migratedDb(path); opened.push(db); return db; };
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true, ...over,
});
const STATE = ['state'] as const;
const lead = set8b('state').lead;
const n = (db: Database, sql: string, ...args: (string | number)[]) => db.query<{ n: number }, (string | number)[]>(sql).get(...args)!.n;
const prov = (db: Database, table = lead) => n(db, 'SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?', table);
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const nomicId = () => spaceFromAttribution(GPU_ATTR, 768, new WriterProvider().modelId)!.spaceId;

/** A file-backed project switched to the 8B (state; nomic filled first so it is declared, then retained). */
async function switched(dir: string) {
  const db = fresh(join(dir, 'sams.db'));
  const ids = [addEntry(db, 'restore alpha'), addEntry(db, 'restore beta'), addEntry(db, longText('restore long'))];
  while (await backfillStateEntryEmbeddings(db, new WriterProvider(), 50) > 0) { /* drain */ }
  pinSpace(db, Q.spaceId, 'switch', env(), STATE);
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'restore', resolver: resolverFor(provider) });
  expect((await createSpaceSwitchSupervisor(db, env(), resolverFor(provider)).advance()).switched).toEqual(['state']);
  return { db, ids, provider };
}
/** performBackup, then the plugin's open sequence on the copy (the restore path). */
async function backupAndRestore(db: Database, dir: string): Promise<Database> {
  const backup = await performBackup(db, 1, { ...getDefaultBackupConfig(), backupPath: join(dir, 'backups'), brotliMaxSize: 0 }, dir, true, true);
  const copy = new Database(backup!.path); opened.push(copy);
  expect(loadExtensions(copy).vecLoaded).toBe(true);
  copy.exec('PRAGMA foreign_keys=ON');
  ensureIndexTables(copy, { vecLoaded: true });
  expect(initializeProjectDatabase(copy).migrationResult.success).toBe(true);
  prepareVectorRecoveryStartup(copy);
  applyVecSchema(copy);
  return copy;
}

test('G-RESTORE: a backup taken after purge restores the active 8B family empty with catching_up; nomic stays gone; the refill clears it', async () => {
  const dir = createIsolatedTestDir('cp108-restore'); dirs.push(dir);
  const { db, provider } = await switched(dir);
  reconcileVectorConsumers(db, env({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [nomicId()] } }));
  expect(readVectorConsumer(db, 'state')).toMatchObject({ active_table: lead, retained_table: null });
  const copy = await backupAndRestore(db, dir);
  expect(tableExists(copy, lead)).toBe(true);
  expect(tableExists(copy, 'vec_state_entries')).toBe(false);
  expect(n(copy, `SELECT count(*) AS n FROM ${lead}`)).toBe(0);
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).not.toBeNull();
  expect(spaceSwitchStatus(copy)!.find(c => c.consumer === 'state')!.active.counts).toMatchObject({ current: 3, complete: 0, pending: 4 });
  await drainSpaceFamilies(copy, provider, { owner: 'restore', resolver: resolverFor(provider) });
  await createSpaceSwitchSupervisor(copy, env(), resolverFor(provider)).advance();
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).toBeNull();
  expect(meaningUsable(copy, lead, Q)).toMatchObject({ usable: true });
});

test('G-RESTORE: restored onto a computer that cannot serve the 8B, the active family stays empty and catching up; it fills once the realm serves', async () => {
  const dir = createIsolatedTestDir('cp108-restore'); dirs.push(dir);
  const { db, provider } = await switched(dir);
  const copy = await backupAndRestore(db, dir);
  const noRealm = () => ({ provider: null, reason: 'binding_not_admitted' as const });
  const here = env({ canServe: space => space !== Q.spaceId });
  expect(await drainSpaceFamilies(copy, provider, { owner: 'restore', resolver: noRealm })).toMatchObject({ calls: 0 });
  await createSpaceSwitchSupervisor(copy, here, noRealm).advance();
  expect(readVectorConsumer(copy, 'state')).toMatchObject({ active_table: lead });
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).not.toBeNull();
  // Moved to a computer that serves it: the same family fills and the note clears.
  await drainSpaceFamilies(copy, provider, { owner: 'restore', resolver: resolverFor(provider) });
  await createSpaceSwitchSupervisor(copy, env(), resolverFor(provider)).advance();
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).toBeNull();
});

test('G-RESTORE: a failed individual strip keeps 8B state provenance through either nomic pending route; a content edit still invalidates', async () => {
  for (const shielded of [true, false]) {
    const dir = createIsolatedTestDir('cp108-restore'); dirs.push(dir);
    const { db, ids } = await switched(dir);
    // backup.ts's order on its copy: nomic's tables dropped, then the per-space families, then the state flip.
    db.exec('DROP TABLE vec_state_entries'); db.query("DELETE FROM vector_provenance WHERE vec_table='vec_state_entries'").run();
    const held = db.query(`SELECT rowid FROM ${lead}`).iterate(); held.next(); // an open cursor makes the DROP fail
    const removed = normalizeBackupSpaceFamilies(db, { vecLoaded: true, removed: new Set(['vec_state_entries']) });
    held.return?.();
    expect(removed).not.toContain(lead);
    expect([tableExists(db, lead), prov(db)]).toEqual([true, 3]);
    if (shielded) db.transaction(() => markLegacySourcesPending(db, 'state'))();
    else db.exec("UPDATE state_entries SET embedding_status='pending' WHERE embedding_status != 'pending'"); // the unshielded flip
    expect(n(db, "SELECT count(*) AS n FROM state_entries WHERE embedding_status<>'pending'")).toBe(0);
    expect(prov(db)).toBe(3); // ISC 14406: pending is a nomic-only signal for state, even without shielding
    expect(familyIntegrityGate(db, lead)).toBeNull(); // existing triggers remain/re-install exactly
    db.query('UPDATE state_entries SET content=? WHERE id=?').run('actual text edit after the pending reset', ids[0]!);
    expect(prov(db)).toBe(2); // the content signal still invalidates the changed row
  }
});

test('integrity gate: a trigger dropped by hand withholds the family; the owning open re-installs and flags it; the audit releases it', async () => {
  const dir = createIsolatedTestDir('cp108-restore'); dirs.push(dir);
  const { db, ids } = await switched(dir);
  db.exec(`DROP TRIGGER vp_${lead}_content`);
  const foreign = new Database(join(dir, 'sams.db'), { readonly: true }); opened.push(foreign);
  loadExtensions(foreign);
  expect(familyIntegrityGate(foreign, lead)).toBe('checking'); // another project's read-only search, before any owning open
  // Written while the trigger was missing: the stored 8B vector no longer describes the text.
  db.query('UPDATE state_entries SET content=? WHERE id=?').run('changed while the trigger was missing', ids[0]!);
  expect(prov(db)).toBe(3);
  prepareVectorRecoveryStartup(db); // the owning open: triggers back, family flagged
  expect(familyIntegrityGate(db, lead)).toBe('checking');
  expect(db.query('SELECT value FROM project_meta WHERE key=?').get(`vector_checking:${lead}`)).toEqual({ value: 'true' });
  sweepPieceSets(db, set8b('state'));
  const audit = await auditVectorCurrency(db, lead as never);
  expect(audit.quarantined).toBe(1); // the stale vector is removed, never compared
  expect(familyIntegrityGate(db, lead)).toBeNull();
  expect(familyIntegrityGate(foreign, lead)).toBeNull();
  expect(meaningUsable(db, lead, Q)).toMatchObject({ usable: true });
});

test('integrity gate: a newer repair made between the audit\'s inspection and its deletion survives', async () => {
  const dir = createIsolatedTestDir('cp108-restore'); dirs.push(dir);
  const { db, ids } = await switched(dir);
  db.exec(`DROP TRIGGER vp_${lead}_content`);
  db.query('UPDATE state_entries SET content=? WHERE id=?').run('stale for the audit', ids[1]!);
  prepareVectorRecoveryStartup(db);
  const before = db.query<{ pid: number }, [string, number]>('SELECT pid FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(lead, ids[1]!)!.pid;
  const audit = await auditVectorCurrency(db, lead as never, {
    beforeConditionalWrite: async () => {
      // A producer re-makes the row for its current text between the inspection and the deletion.
      expect(storeVector(db, { table: lead as never, rowid: ids[1]!, sourceText: 'stale for the audit',
        vector: fakeVector(prepareDocumentForSpace('stale for the audit', 'tq1')), attribution: QWEN3_8B_ATTRIBUTION, path: 'batch', replace: true,
        mode: 'gpu', dimensions: 1024, modelId: 'Qwen/Qwen3-Embedding-8B-GGUF' })).toMatchObject({ stored: true });
    },
  });
  expect(audit).toMatchObject({ findings: 1, quarantined: 0 });
  const after = db.query<{ pid: number }, [string, number]>('SELECT pid FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(lead, ids[1]!);
  expect(after!.pid).toBeGreaterThan(before);
  expect(n(db, `SELECT count(*) AS n FROM ${lead} WHERE rowid=?`, ids[1]!)).toBe(1);
});
