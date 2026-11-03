/** ISC 14406 item 5: CP-111's layout-only repair cannot consume an older build's unseen source-rebuild event. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { ensureIndexTables, INDEX_TABLES_RECREATED_KEY } from '../../src/core/schema.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { FAMILY_REBUILD_SEEN_KEY, familyIntegrityGate, familyRebuildPending } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { clearRebuiltSpaceFamilies } from '../../src/lifecycle/space-switch.js';
import { getStatus } from '../../src/read/status.js';
import { seedReadyFiles, seedSession } from '../fixtures/cp106-writer-fixture.js';
import { arrange, fake8b, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
beforeEach(() => __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} }));
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) db.close();
});
const OLD = '2026-10-30T00:00:00.000Z', LATER = '2026-10-31T00:00:00.000Z';
const meta = (db: Database, key: string) => db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(key)?.value;
const put = (db: Database, key: string, value: string) => db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
const provenance = (db: Database, table: string) => db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(table)!.n;
async function setup(declaredAt = '2026-10-29 00:00:00') {
  const db = migratedDb(); opened.push(db);
  seedReadyFiles(db, ['file text from before the old restore']);
  seedSession(db, 'session text from before the old restore');
  for (const consumer of ['files', 'sessions'] as const) arrange(db, consumer, 'active');
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'restore-event', resolver: resolverFor(provider) });
  for (const consumer of ['files', 'sessions'] as const) {
    expect(provenance(db, set8b(consumer).lead)).toBe(1);
    db.query('UPDATE vector_table_spaces SET declared_at=? WHERE vec_table=?').run(declaredAt, set8b(consumer).lead);
  }
  // The record an older restore wrote; it did not know that the newer per-space permissions also need clearing.
  const old = JSON.stringify({ at: OLD, created: ['project_files', 'session_message_embeddings', 'session_content_fts'],
    deferred: [], dropped: ['project_file_manifest'], vector_tables_recreated: ['vec_project_files', 'vec_session_messages'], session_index_reset: true });
  put(db, INDEX_TABLES_RECREATED_KEY, old);
  db.exec('DROP TRIGGER cp111_file_source_update'); // newer layout repair, without rebuilding either source table
  return { db, old };
}

test('an old unseen rebuild followed by a layout repair still withholds/clears both 8B families and discloses catch-up', async () => {
  const { db } = await setup();
  expect(ensureIndexTables(db, { vecLoaded: true, now: () => new Date(LATER) }).created).toEqual([]);
  const event = JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!);
  expect(event).toMatchObject({ at: OLD, created: ['project_files', 'session_message_embeddings', 'session_content_fts'],
    dropped: ['project_file_manifest'], vector_tables_recreated: ['vec_project_files', 'vec_session_messages'], session_index_reset: true });
  for (const consumer of ['files', 'sessions'] as const) expect(familyIntegrityGate(db, set8b(consumer).lead)).toBe('checking');
  const report = (await getStatus({ readDb: db, federationDb: null, projectPath: 'restore-event-fixture', embeddingProvider: null }, {})).projects[0];
  expect(report).toMatchObject({ index_tables_recreated: { at: OLD, session_index_reset: true, session_rebuild: 'in_progress' } });
  expect(clearRebuiltSpaceFamilies(db)).toEqual(['files', 'sessions']);
  for (const consumer of ['files', 'sessions'] as const) {
    expect(provenance(db, set8b(consumer).lead)).toBe(0);
    expect(familyIntegrityGate(db, set8b(consumer).lead)).toBeNull();
    expect(readVectorConsumer(db, consumer)!.catching_up_since).not.toBeNull();
  }
  expect(meta(db, FAMILY_REBUILD_SEEN_KEY)).toBe(meta(db, INDEX_TABLES_RECREATED_KEY));
  expect(clearRebuiltSpaceFamilies(db)).toEqual([]); // still consumed once
});

test('control: a source rebuild older than the family declaration does not become newer just because layout was repaired', async () => {
  const { db } = await setup('2026-10-30 12:00:00');
  ensureIndexTables(db, { vecLoaded: true, now: () => new Date(LATER) });
  expect(JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!).at).toBe(OLD);
  expect(clearRebuiltSpaceFamilies(db)).toEqual([]);
  for (const consumer of ['files', 'sessions'] as const) {
    expect(familyRebuildPending(db, set8b(consumer).lead)).toBe(false);
    expect(provenance(db, set8b(consumer).lead)).toBe(1);
  }
});

test('control: an owner-seen event is not merged into the new layout event; a no-gap open still writes nothing', async () => {
  const { db, old } = await setup();
  put(db, FAMILY_REBUILD_SEEN_KEY, old);
  ensureIndexTables(db, { vecLoaded: true, now: () => new Date(LATER) });
  expect(JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!)).toMatchObject({ at: LATER, created: [], session_index_reset: false });
  const changes = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
  const raw = meta(db, INDEX_TABLES_RECREATED_KEY);
  expect(ensureIndexTables(db, { vecLoaded: true }).outcome).toBe('present');
  expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(changes);
  expect(meta(db, INDEX_TABLES_RECREATED_KEY)).toBe(raw);
});

test('a concurrent catalog repair unions its created table with the older unseen source-table names', async () => {
  const { db } = await setup();
  db.exec('DROP TABLE session_index_directories');
  expect(ensureIndexTables(db, { vecLoaded: true, now: () => new Date(LATER) }).created).toEqual(['session_index_directories']);
  const event = JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!);
  expect(event.created).toEqual(['project_files', 'session_message_embeddings', 'session_content_fts', 'session_index_directories']);
  expect(event.at).toBe(OLD);
  expect(clearRebuiltSpaceFamilies(db)).toEqual(['files', 'sessions']);
});
