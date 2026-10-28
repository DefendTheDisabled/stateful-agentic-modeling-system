import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS } from '../../src/constants.js';
import { processFile, type FileSourceFamilyOps } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { fileRows } from '../../src/files/db.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cp111-rows-')), db = new Database(':memory:'); applySchema(db);
  const put = (text: string) => writeFileSync(join(root, 'a.md'), text);
  const process = (options: Parameters<typeof processFile>[7] = {}) => processFile(db, root, 'a.md',
    DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null, options);
  const rows = () => fileRows<any>(db, 'SELECT * FROM project_files ORDER BY source_start_utf16');
  return { root, db, put, process, rows };
}

describe('CP111 real producer atomic source partition', () => {
  test('source includes headings/CRLF/separators, capped and located; touch retains IDs/status', () => {
    const x = setup(); try {
      const text = '# A\r\n\r\n' + 'long paragraph '.repeat(600) + '\r\n# B\r\nend\r\n'; x.put(text);
      expect(x.process({ onError(error) { throw error; } }).outcome).toBe('indexed'); const before = x.rows();
      expect(before.map(r => r.chunk_content).join('')).toBe(text);
      expect(before.every(r => r.chunk_content.length <= 2048)).toBeTrue();
      x.db.exec("UPDATE project_files SET embedding_status='complete'");
      const revision = x.db.query<{ source_revision: number }, []>('SELECT source_revision FROM project_file_manifest').get()!.source_revision;
      utimesSync(join(x.root, 'a.md'), new Date(), new Date(Date.now() + 3000));
      expect(x.process().outcome).toBe('unchanged');
      expect(x.rows().map(r => [r.id, r.embedding_status])).toEqual(before.map(r => [r.id, 'complete']));
      expect(x.db.query<{ source_revision: number }, []>('SELECT source_revision FROM project_file_manifest').get()!.source_revision).toBe(revision);
    } finally { x.db.close(); }
  });
  test('append keeps pre-tail inputs/IDs; no retained body assignment or unnecessary heading FTS update', () => {
    const x = setup(); try {
      const text = '# A\n' + Array.from({ length: 350 }, (_, i) => `Paragraph ${i} ${'words '.repeat(20)}\n\n`).join('');
      x.put(text); x.process(); const before = x.rows(); const boundary = before.at(-2).source_start_utf16;
      x.db.exec(`CREATE TABLE assignments(n INTEGER); INSERT INTO assignments VALUES(0);
        CREATE TRIGGER body_assignment AFTER UPDATE OF chunk_content ON project_files BEGIN UPDATE assignments SET n=n+1; END;`);
      x.put(text + 'appended line\n'); x.process(); const after = x.rows();
      for (const old of before.filter(r => r.source_end_utf16 <= boundary)) expect(after.find(r => r.id === old.id)?.chunk_content).toBe(old.chunk_content);
      expect(x.db.query<{ n: number }, []>('SELECT n FROM assignments').get()!.n).toBe(0);
    } finally { x.db.close(); }
  });
  test('duplicate/reordered inputs are a multiset and uniqueness moves are collision-safe', () => {
    const x = setup(); try {
      x.put('# A\nbody\n# A\nbody\n# B\nother\n'); x.process(); const before = x.rows();
      x.put('# B\nother\n# A\nbody\n# A\nbody\n'); expect(x.process().outcome).toBe('indexed');
      expect(x.rows().map(r => r.id).sort()).toEqual(before.map(r => r.id).sort());
      expect(new Set(x.rows().map(r => r.id)).size).toBe(x.rows().length);
    } finally { x.db.close(); }
  });
  test('failure rolls back partition/hash; content-free error remains alongside last good data', () => {
    const x = setup(); try {
      x.put('# A\nold\n'); expect(x.process().outcome).toBe('indexed'); const before = x.rows(); expect(before.length).toBeGreaterThan(0);
      const hash = x.db.query<{ file_hash: string }, []>('SELECT file_hash FROM project_file_manifest').get()!.file_hash;
      x.db.exec("CREATE TRIGGER injected BEFORE INSERT ON project_files WHEN new.chunk_content LIKE '%new%' BEGIN SELECT RAISE(ABORT,'injected'); END");
      x.put('# A\nnew\n'); expect(x.process().outcome).toBe('error');
      expect(x.rows()).toEqual(before);
      expect(x.db.query<{ file_hash: string }, []>('SELECT file_hash FROM project_file_manifest').get()!.file_hash).toBe(hash);
    } finally { x.db.close(); }
  });
  test('newer completed producer defeats an older parse without overwriting it', () => {
    const x = setup(); try {
      x.put('# A\nbase\n'); x.process(); x.put('# A\nolder parse\n');
      const answer = x.process({ beforeCommit() { x.put('# A\nnewest\n'); x.process(); } });
      expect(answer.outcome).toBe('retry'); expect(x.rows().map(r => r.chunk_content).join('')).toContain('newest');
    } finally { x.db.close(); }
  });
  test('family adapter removes only unmatched IDs, never equal-text survivors', () => {
    const x = setup(); try {
      x.put('# A\nkeep\n# B\nreplace\n'); x.process(); const before = x.rows(), removed: number[] = [];
      const ops: FileSourceFamilyOps = { remove(_db, ids) { removed.push(...ids); return { removed: ids.length, pending: false }; },
        cleanup() { return { removed: 0, pending: false }; } };
      x.put('# A\nkeep\n# B\nnew\n'); x.process({ familyOps: ops });
      expect(removed).toEqual([before[1].id]); expect(x.rows()[0].id).toBe(before[0].id);
      expect(x.rows()[1].id).toBeGreaterThan(before[1].id);
    } finally { x.db.close(); }
  });
  test('unsafe names rejected before any body reader; no real env fixture is opened', () => {
    const x = setup(); try {
      let reads = 0; const readBytes = (path: string) => { reads++; return readFileSync(path); };
      const scope = new FileScope({ file_include_patterns: ['**'], file_scope_allow_patterns: ['**'] });
      for (const path of ['.env.local/a.md', 'x/db.sqlite', '../outside.md', 'x/password.env']) {
        expect(processFile(x.db, x.root, path, {}, {}, [], null, { scope, readBytes }).outcome).toBe('excluded');
      }
      expect(reads).toBe(0);
    } finally { x.db.close(); }
  });
  test('bad latest decode preserves last valid partition and records a versioned failure', () => {
    const x = setup(); try {
      x.put('# A\nkeep\n'); x.process(); const before = x.rows();
      writeFileSync(join(x.root, 'a.md'), new Uint8Array([65, 0, 66]));
      expect(x.process().outcome).toBe('error'); expect(x.rows()).toEqual(before);
      const error = x.db.query<{ error_message: string }, []>('SELECT error_message FROM project_file_manifest').get()!.error_message;
      expect(JSON.parse(error)).toMatchObject({ v: 1, kind: 'decode', code: 'nul_byte' });
    } finally { x.db.close(); }
  });
});
