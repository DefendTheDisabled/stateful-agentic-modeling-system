import { test, expect } from 'bun:test';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writerDb, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { backfillFileEmbeddings, processFile } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../src/files/source-state.js';

class UnavailableProvider extends WriterProvider {
  override async embedDocumentBatchAttributed(texts: string[]) {
    this.batchCalls.push([...texts]);
    return { vectors: texts.map(() => null), attributions: texts.map(() => null),
      bindings: texts.map(() => null), failureClass: 'service' as const };
  }
}

for (const injected of [false, true]) test(`all-failed file reset ${injected ? 'contains an injected transaction failure' : 'still returns claims to pending'}`, async () => {
  const db = writerDb(), root = createIsolatedTestDir('cp111-reset-');
  try {
    const scope = new FileScope(), producer = attachFileProducer(db, scope, { startup: true });
    for (const path of ['a.md', 'b.md']) {
      writeFileSync(join(root, path), `words in ${path}`);
      expect(processFile(db, root, path, scope.config.file_category_suffixes, scope.config.file_authority_patterns,
        [], null, { scope, producer }).outcome).toBe('indexed');
    }
    publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
    expect(publishFileSourceReady(db, producer)).toBeTrue();
    const ids = db.query<{ id: number }, []>('SELECT id FROM project_files ORDER BY id').all().map(row => row.id);
    if (injected) db.exec(`CREATE TRIGGER fail_reset BEFORE UPDATE OF embedding_status ON project_files
      WHEN old.embedding_status='in_progress' AND new.embedding_status='pending' AND new.id=${ids[1]}
      BEGIN SELECT RAISE(ABORT,'injected allFailed reset'); END`);
    const provider = new UnavailableProvider();
    // Both rows were claimed and inference returned service failure; failure is inside the reset transaction.
    expect(await backfillFileEmbeddings(db, provider, 2)).toBe(0);
    expect(provider.batchCalls).toHaveLength(1);
    const states = db.query<{ embedding_status: string }, []>('SELECT embedding_status FROM project_files ORDER BY id').all();
    expect(states.map(row => row.embedding_status)).toEqual(injected ? ['in_progress', 'in_progress'] : ['pending', 'pending']);
    expect(db.inTransaction).toBeFalse();
    expect(db.query('SELECT rowid FROM vec_project_files').all()).toEqual([]);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
