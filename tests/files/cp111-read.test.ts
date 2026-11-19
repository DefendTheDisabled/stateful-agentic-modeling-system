import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { FileScope } from '../../src/files/scope.js';
import { processFile } from '../../src/files/indexer.js';
import { fileSourceReadContext } from '../../src/files/source-read.js';
import { attachFileProducer, publishFileSourceScan, publishFileSourceReady } from '../../src/files/source-state.js';
import { searchFileProject } from '../../src/files/search.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';

function fixture() { const db = new Database(':memory:'); applySchema(db); const root = mkdtempSync(join(tmpdir(), 'cp111-read-')); return { db, root, scope: new FileScope() }; }
function legacy(db: Database, path: string, text: string) {
  const id = Number(db.prepare(`INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,index_status)
    VALUES(?,'legacy',0,1,'indexed')`).run(path).lastInsertRowid);
  db.prepare(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,section_heading)
    VALUES(?,'legacy','legacy',0,?,'heading')`).run(id, text);
}
function index(x: ReturnType<typeof fixture>, path: string, text: string) {
  writeFileSync(join(x.root, path), text);
  expect(processFile(x.db, x.root, path, x.scope.config.file_category_suffixes, x.scope.config.file_authority_patterns, [], null, { scope: x.scope }).outcome).toBe('indexed');
}

test('within-project initial new+legacy mixed page; old rows qualified/null, current rows exact', () => {
  const x = fixture(); try {
    legacy(x.db, 'legacy.md', 'needle legacy'); index(x, 'a.md', '# A\nneedle current\n');
    const output = searchFileProject(x.db, { query: 'needle' }, 'p', null, undefined, { sourceRoot: x.root }) as any;
    expect(output.results).toHaveLength(2);
    expect(output.results.find((row: any) => row.file_path === 'legacy.md')).toMatchObject({ legacy_layout: true, source_start_utf16: null });
    expect(output.results.find((row: any) => row.file_path === 'a.md')).toMatchObject({ source_start_utf16: 0, source_end_utf16: 19 });
    expect(output.file_index.legacy_layout).toBeTrue();
  } finally { x.db.close(); }
});
test('last valid partition remains searchable while dirty or after a source error', () => {
  const x = fixture(); try {
    index(x, 'a.md', '# A\nneedle\n');
    for (const status of ['dirty', 'error']) {
      x.db.query('UPDATE project_file_manifest SET index_status=?').run(status);
      const output = searchFileProject(x.db, { query: 'needle' }, 'p', null, undefined, { sourceRoot: x.root }) as any;
      expect(output.results).toHaveLength(1); expect(output.results[0].index_state).toBe(status === 'dirty' ? 'source_changed' : 'source_error');
    }
  } finally { x.db.close(); }
});
test('post-first unsupported writer cannot reopen a downgraded partition', () => {
  const x = fixture(); try {
    index(x, 'a.md', '# A\nneedle\n'); const token = attachFileProducer(x.db, x.scope);
    publishFileSourceScan(x.db, token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
    expect(publishFileSourceReady(x.db, token)).toBeTrue();
    x.db.exec("UPDATE project_files SET chunk_content='needle old writer',source_start_utf16=NULL,source_end_utf16=NULL");
    expect(searchFileProject(x.db, { query: 'needle' }, 'p').results).toHaveLength(0);
  } finally { x.db.close(); }
});
test('hard name guard before payload and constant JSON binding regardless of forbidden cardinality', () => {
  const x = fixture(); try {
    legacy(x.db, 'safe.md', 'needle safe');
    for (let i = 0; i < 1001; i++) legacy(x.db, `.env.private${i}/data.md`, 'needle forbidden fixture');
    const context = fileSourceReadContext(x.db); expect(context.params).toHaveLength(1);
    x.db.exec('PRAGMA query_only=ON');
    const output = searchFileProject(x.db, { query: 'needle', max_results: 8 }, 'p');
    expect(output.results).toHaveLength(1); expect(output.results[0].file_path).toBe('safe.md');
  } finally { x.db.close(); }
});
test('legacy shape without CP111 columns remains query-only searchable, not remotely migrated', () => {
  const db = new Database(':memory:'); try {
    db.exec(`CREATE TABLE project_meta(key TEXT PRIMARY KEY,value TEXT,modified_at TEXT);
      CREATE TABLE project_file_manifest(id INTEGER PRIMARY KEY,file_path TEXT,file_category TEXT,write_authority TEXT,file_mtime REAL,file_size INTEGER,index_status TEXT);
      CREATE TABLE project_files(id INTEGER PRIMARY KEY,file_id INTEGER,chunk_content TEXT,section_heading TEXT,line_start INTEGER,line_end INTEGER);
      CREATE VIRTUAL TABLE project_files_fts USING fts5(chunk_content,section_heading,content='project_files',content_rowid='id',tokenize='porter ascii');
      INSERT INTO project_file_manifest VALUES(1,'old.md','project_file','project',0,1,'indexed');
      INSERT INTO project_files VALUES(1,1,'needle old','heading',1,1);
      INSERT INTO project_files_fts(rowid,chunk_content,section_heading) VALUES(1,'needle old','heading'); PRAGMA query_only=ON;`);
    const before = db.query('PRAGMA table_info(project_files)').all();
    const output = searchFileProject(db, { query: 'needle' }, 'p') as any;
    expect(output.results[0]).toMatchObject({ source_start_utf16: null, source_end_utf16: null, legacy_layout: true });
    expect(output.file_index.phase).toBe('legacy_layout'); expect(db.query('PRAGMA table_info(project_files)').all()).toEqual(before);
  } finally { db.close(); }
});
test('status separates sampled pruning/source work/unknown scopes from vector progress without bodies', () => {
  const x = fixture(); try {
    index(x, 'a.md', '# A\nneedle\n'); const token = attachFileProducer(x.db, x.scope);
    publishFileSourceScan(x.db, token, { unresolved: [{ path: 'unknown', code: 'EACCES' }], excluded_files_observed: { soft_scope: 1 }, pruned_dirs: { soft_scope: 2 } });
    const output = fileIndexStatus(x.db, x.scope.config) as any;
    expect(output.excluded_files_observed.soft_scope).toBe(1); expect(output.pruned_dirs.counts.soft_scope).toBe(2);
    expect(output.pruned_dirs.contents).toBe('not enumerated'); expect(output.exception_bound_ok).toBeFalse();
    expect(output.vector_progress).toContain('vector_provenance');
    expect(output.vector_progress).toContain('unembeddable_chunks describes only the nomic family');
    expect(JSON.stringify(output)).not.toContain('needle');
  } finally { x.db.close(); }
});
