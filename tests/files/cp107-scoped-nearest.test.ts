import { expect, spyOn, test } from 'bun:test';
import * as nearest from '../../src/embedding/vec0-nearest.js';
import { searchFileProject } from '../../src/files/search-snapshot.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { presentFileSearchPage } from '../../src/plugin/file-search-page.js';
import { attestTestVectors, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
import { cleanupDb, createTestDb } from '../fixtures/test-helpers.js';

test('CP-107 S2: exact filtered neighbors survive file hydration, cross-chunk ties and the depth cut', () => {
  const { db, vecAvailable } = createTestDb();
  const helper = spyOn(nearest, 'scopedNearest');
  try {
    expect(vecAvailable).toBe(true);
    const file = db.prepare(`INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
      VALUES (?, 'hash', 0, 12, 'markdown', 'spec', 'user_authored', 'indexed') RETURNING id`);
    const target = (file.get('inside/target.md') as { id: number }).id;
    const outside = (file.get('other/control.md') as { id: number }).id;
    const empty = (file.get('empty/no-vector.md') as { id: number }).id;
    const atCap = (file.get('edge/at.md') as { id: number }).id;
    const extra = (file.get('edge/extra.md') as { id: number }).id;
    const chunk = db.prepare(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,line_start,line_end,section_heading,embedding_status)
      VALUES (?, ?, 'hash', 0, ?, 1, 2, ?, 'complete') RETURNING id`);
    const vec = db.prepare('INSERT INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)');
    const query = new Float32Array(768); query[0] = 1;
    const q = query.slice(); q[0] = 0; q[1] = 1;
    const ids: number[] = [];
    const targets = new Set([0, 1, 1024, 1025, 1026]);
    try {
      db.transaction(() => {
        for (let i = 0; i < 2080; i++) {
          const name = `heading-${i}`;
          // With 2,080 physical rows the shared ratio admits 65, so the extra row distinguishes the stricter file cap.
          const fileId = targets.has(i) ? target : i >= 3 && i < 67 ? atCap : i === 67 ? extra : outside;
          const id = (chunk.get(fileId, name, `${name} excerpt`, name) as { id: number }).id;
          vec.run(id, targets.has(i) ? q : query);
          ids.push(id);
        }
        chunk.get(empty, 'no-vector', 'no vector', 'no-vector');
        attestTestVectors(db, 'vec_project_files', ids);
      })();
    } finally { file.finalize(); chunk.finalize(); vec.finalize(); }
    const params = { query: 'no-keyword-match-zycvr', file_path_pattern: 'inside/*', max_results: 1 };
    const search = (p = params) => searchFileProject(db, p, 'cp107-test', query, undefined, { querySpace: TEST_VECTOR_SPACE });
    const positions = db.query<{ chunk_id: number }, [number]>('SELECT chunk_id FROM vec_project_files_rowids WHERE rowid=?');
    expect(positions.get(ids[0]!)?.chunk_id).not.toBe(positions.get(ids[1024]!)?.chunk_id);
    const order = [1, 0, 1026, 1025, 1024]; // earlier chunk first; descending offset on a tie within that chunk
    const actual = search();
    expect(helper).toHaveBeenCalledTimes(1);
    expect(helper.mock.results[0]?.value).toEqual(order.slice(0, 3).map(i => ({ rowid: ids[i]!, distance: Math.fround(Math.sqrt(2)) })));
    expect(actual.results.map(r => r.section_heading)).toEqual(['heading-1']);
    expect(actual.total_matches).toBe(3);
    const all = search({ ...params, max_results: 5 });
    expect(all.results.map(r => r.section_heading)).toEqual(order.map(i => `heading-${i}`));
    const noVectors = search({ ...params, file_path_pattern: 'empty/*' });
    expect(helper.mock.results[2]?.value).toEqual([]);
    expect(noVectors.results).toEqual([]);
    const edge = search({ ...params, file_path_pattern: 'edge/at.md' });
    expect(helper.mock.results[3]?.value).toHaveLength(3);
    const above = search({ ...params, file_path_pattern: 'edge/*' });
    expect(helper.mock.results[4]?.value).toBeNull();
    const dense = search({ ...params, file_path_pattern: '*' });
    expect(helper.mock.results[5]?.value).toBeNull();
    const unfiltered = search({ ...params, file_path_pattern: '' });
    expect(helper).toHaveBeenCalledTimes(6);
    expect(dense.results[0]?.file_path).toBe('other/control.md');
    expect(unfiltered.results[0]?.file_path).toBe('other/control.md');
    helper.mockImplementation(() => null);
    const baseline = search();
    expect(actual).toEqual(baseline);
    expect(all).toEqual(search({ ...params, max_results: 5 }));
    expect(noVectors).toEqual(search({ ...params, file_path_pattern: 'empty/*' }));
    expect(edge).toEqual(search({ ...params, file_path_pattern: 'edge/at.md' }));
    expect(above).toEqual(search({ ...params, file_path_pattern: 'edge/*' }));
    for (const budget of [4096, 1024]) expect(formatSearchOutputText(presentFileSearchPage({ ...actual }, { budget }).value))
      .toBe(formatSearchOutputText(presentFileSearchPage({ ...baseline }, { budget }).value));
  } finally { helper.mockRestore(); cleanupDb(db); }
});
