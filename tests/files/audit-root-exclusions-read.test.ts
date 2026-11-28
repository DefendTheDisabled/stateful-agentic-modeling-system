/**
 * Design audit SAMS-03, review round 1 (2026-11-27): rows a project's index still holds under one of the calling home's
 * projectRootsExclude folders, as an earlier index or another home sharing the store leaves them, before any
 * reconciliation removes them. Neither the keyword list nor the meaning list serves them; a filter that matches only them
 * starts no query inference; and sams_status's file examples do not name them.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';
import { AttributedMockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';

const probe = createTestDb();
const vectorTest = test.skipIf(!probe.vecAvailable);
if (!probe.vecAvailable) console.warn('SAMS-03 read tests skipped: sqlite-vec could not load');
cleanupDb(probe.db);

// Every chunk reads "<name> aubergine specimen"; QUERY shares no word with them, so a result for it can only come
// through the meaning list.
const QUERY = 'unshared vocabulary';
const home = { project_id: 'audit-a03-read', root: 'C:/audit-a03-read-project' };
let db: Database;
let provider: AttributedMockEmbeddingProvider;
beforeEach(() => { const created = createTestDb(); db = created.db; provider = new AttributedMockEmbeddingProvider(); });
afterEach(() => cleanupDb(db));

function unitVector(cosine: number): Float32Array {
  const vector = new Float32Array(768); vector[0] = cosine; vector[1] = Math.sqrt(1 - cosine * cosine); return vector;
}
function addFile(path: string, status = 'indexed', error: string | null = null): number {
  return db.query<{ id: number }, [string, string, string, string | null]>(`
    INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size, parser_type, file_category,
      write_authority, index_status, error_message)
    VALUES (?, ?, 0, 0, 'markdown', 'project_file', 'project', ?, ?) RETURNING id`).get(path, `hash:${path}`, status, error)!.id;
}
function addChunk(fileId: number, name: string, vector: Float32Array): void {
  const id = db.query<{ id: number }, [number, string, string, string, string]>(`
    INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content, line_start, line_end,
      section_heading, embedding_status)
    VALUES (?, ?, ?, 0, ?, 1, 2, ?, 'complete') RETURNING id`).get(fileId, name, `h:${name}`, `${name} aubergine specimen`, name)!.id;
  db.query('INSERT INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)').run(id, vector);
  attestTestVectors(db, 'vec_project_files', [id]);
}
/** Bind this home's excluded folders to the connection, as the native host does (plugin/index.ts track). Imported here,
 * so that on a build without SAMS-03 each test fails by itself. */
async function exclude(folders: string[]) {
  const { bindRootExclusions } = await import('../../src/core/root-exclusions.js');
  bindRootExclusions(db, () => folders);
}
const paths = (out: { results: Array<{ file_path: string }> }) => out.results.map(row => row.file_path).sort();

vectorTest('SAMS-03 round 1: stale rows under an excluded folder are served by neither the meaning nor the keyword list', async () => {
  addChunk(addFile('scratch/near.md'), 'excluded-near', unitVector(0.99));
  addChunk(addFile('kept/far.md'), 'kept-far', unitVector(0.5));
  provider.registerQueryEmbedding(QUERY, unitVector(1));
  // Control: with no exclusion the nearest row is the excluded folder's, through the meaning list.
  const open = await executeFileSearchAsync(db, { query: QUERY, max_results: 5 }, provider, home);
  expect(paths(open)).toEqual(['kept/far.md', 'scratch/near.md']);
  expect(open.results.every(row => row.match_type === 'semantic')).toBe(true);
  await exclude(['scratch']);
  const meaning = await executeFileSearchAsync(db, { query: QUERY, max_results: 5 }, provider, home);
  expect(paths(meaning)).toEqual(['kept/far.md']);
  expect(meaning.total_matches).toBe(1);
  const words = await executeFileSearchAsync(db, { query: 'aubergine', max_results: 5 }, provider, home);
  expect(paths(words)).toEqual(['kept/far.md']);
});

vectorTest('SAMS-03 round 1: a filter matching only excluded rows starts no query inference', async () => {
  addChunk(addFile('scratch/near.md'), 'excluded-near', unitVector(0.99));
  addChunk(addFile('kept/far.md'), 'kept-far', unitVector(0.5));
  provider.registerQueryEmbedding(QUERY, unitVector(1));
  // Control: with no exclusion the filter matches a row, so the query is embedded.
  await executeFileSearchAsync(db, { query: QUERY, file_path_pattern: 'scratch/*' }, provider, home);
  expect(provider.embedQueryCalls).toEqual([QUERY]);
  provider.embedQueryCalls.length = 0;
  await exclude(['scratch']);
  const hidden = await executeFileSearchAsync(db, { query: QUERY, file_path_pattern: 'scratch/*' }, provider, home);
  expect(hidden.results).toEqual([]);
  expect(provider.embedQueryCalls).toEqual([]);
  // An admitted filter still embeds.
  await executeFileSearchAsync(db, { query: QUERY, file_path_pattern: 'kept/*' }, provider, home);
  expect(provider.embedQueryCalls).toEqual([QUERY]);
});

test('SAMS-03 round 1: sams_status file examples never name a file under an excluded folder, nor any in a refused project', () => {
  const failure = JSON.stringify({ v: 1, kind: 'decode', code: 'invalid_utf8' });
  addFile('kept/broken.md', 'error', failure);
  addFile('scratch/broken.md', 'error', failure);
  const named = (status: Record<string, unknown>) => (status.examples as Array<{ path: string }>).map(row => row.path).sort();
  const open = fileIndexStatus(db);
  expect(named(open)).toEqual(['kept/broken.md', 'scratch/broken.md']);
  expect(open).not.toHaveProperty('excluded_folders');
  const closed = fileIndexStatus(db, undefined, ['scratch']);
  expect(named(closed)).toEqual(['kept/broken.md']);
  expect(closed.excluded_folders).toContain('stored index');
  const refused = fileIndexStatus(db, undefined, 'refused');
  expect(named(refused)).toEqual([]);
  expect(refused.excluded_folders).toContain('does not admit');
});
