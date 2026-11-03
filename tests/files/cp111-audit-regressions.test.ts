import { test, expect, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { FileScope } from '../../src/files/scope.js';
import { processFile, type FileSourceFamilyOps } from '../../src/files/indexer.js';
import { attachFileProducer, publishFileSourceScan, publishFileSourceReady, fileSourceState, markFileVectorCleanup, readFileSourceReceipt } from '../../src/files/source-state.js';
import { FileWatcher } from '../../src/files/watcher.js';
import { fileSourceReadContext } from '../../src/files/source-read.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';
import { planFileSourceReconciliation } from '../../src/files/reconcile.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cp111-audit-')), path = join(root, 'fixture.db');
  const db = new Database(path); db.exec('PRAGMA journal_mode=WAL;PRAGMA busy_timeout=0'); applySchema(db);
  const scope = new FileScope(), token = attachFileProducer(db, scope, { startup: true });
  const run = (name: string, options: Parameters<typeof processFile>[7] = {}) => processFile(db, root, name,
    scope.config.file_category_suffixes, scope.config.file_authority_patterns, [], null, { scope, producer: token, ...options });
  return { root, path, db, scope, token, run };
}
test('M1: competing write inside immediate source transaction retries, never poisons project readiness', () => {
  const x = fixture(), peer = new Database(x.path); peer.exec('PRAGMA busy_timeout=0');
  try {
    writeFileSync(join(x.root, 'a.md'), '# A\nold\n'); expect(x.run('a.md').outcome).toBe('indexed');
    publishFileSourceScan(x.db, x.token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
    expect(publishFileSourceReady(x.db, x.token)).toBeTrue();
    writeFileSync(join(x.root, 'a.md'), '# A\nnew\n');
    const familyOps: FileSourceFamilyOps = { remove() { peer.exec("INSERT INTO project_meta(key,value) VALUES('racer','1')"); return { removed: 0, pending: false }; }, cleanup() { return { removed: 0, pending: false }; } };
    expect(x.run('a.md', { familyOps }).outcome).toBe('retry'); expect(fileSourceState(x.db).state).toBe('ready');
    expect(x.db.query("SELECT COUNT(*) AS n FROM project_file_manifest WHERE index_status='error'").get()).toEqual({ n: 0 });
    // Confusable control: the identical second-connection write BEFORE the lock succeeds.
    expect(x.run('a.md', { beforeCommit() { peer.exec("INSERT INTO project_meta(key,value) VALUES('racer','1')"); } }).outcome).toBe('indexed');
    writeFileSync(join(x.root, 'a.md'), '# A\nchanged under held lock\n');
    peer.exec('BEGIN IMMEDIATE'); expect(x.run('a.md').outcome).toBe('retry'); peer.exec('ROLLBACK');
    expect(fileSourceState(x.db).state).toBe('ready');
  } finally { peer.close(); x.db.close(); }
});
test('SH1: one deterministic non-SQLite processing failure is a bounded per-file exception', async () => {
  const x = fixture(); try {
    for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(join(x.root, name), '# A\ntext\n');
    for (const name of ['a.md', 'c.md']) expect(x.run(name).outcome).toBe('indexed');
    expect(x.run('b.md', { readBytes() { throw new RangeError('synthetic'); } }).outcome).toBe('error');
    publishFileSourceScan(x.db, x.token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {}, selected_files: 3 });
    expect(publishFileSourceReady(x.db, x.token)).toBeTrue(); expect(fileSourceState(x.db).exception_files).toBe(1);
    const plan = await planFileSourceReconciliation(x.db, x.root, x.scope); expect(plan.paths).not.toContain('b.md');
  } finally { x.db.close(); }
});
test('SH2: ordinary dirty entry during initial flush is not a structural quiet-tree barrier', async () => {
  const x = fixture(); let watcher: FileWatcher | undefined;
  try {
    for (const name of ['a.md', 'b.md']) writeFileSync(join(x.root, name), '# A\ntext\n');
    publishFileSourceScan(x.db, x.token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {}, selected_files: 2 });
    let calls = 0, published = false;
    const familyOps: FileSourceFamilyOps = { remove() { if (++calls === 2) watcher!.queueFile('a.md'); return { removed: 0, pending: false }; }, cleanup() { return { removed: 0, pending: false }; } };
    watcher = new FileWatcher({ db: x.db, projectPath: x.root, includePatterns: ['**/*.md'], excludePatterns: [], codeExtensions: [],
      categorySuffixes: x.scope.config.file_category_suffixes, authorityPatterns: x.scope.config.file_authority_patterns,
      embeddingProvider: null, scope: x.scope, familyOps, onSourceSettled() { published = publishFileSourceReady(x.db, x.token); } });
    watcher.queueFile('a.md'); watcher.queueFile('b.md'); await watcher.flushPendingFilesAsync();
    expect(watcher.pendingCount).toBe(1); expect(published).toBeTrue(); expect(fileSourceState(x.db).state).toBe('ready');
  } finally { watcher?.stop(); x.db.close(); }
});
test('SH4: cheap source projection and meaning eligibility use certificate metadata, not chunk body scans', () => {
  const x = fixture(); try {
    writeFileSync(join(x.root, 'a.md'), '# A\ntext\n'); x.run('a.md');
    expect(fileSourceState(x.db, { verifySpans: false }).invalid_spans).toBeNull();
    const source = fileSourceReadContext(x.db);
    const plan = x.db.query(`EXPLAIN QUERY PLAN SELECT pf.id FROM project_files pf WHERE pf.file_id IN (${source.manifestSql}) AND ${source.spanSql}`).all(...source.params) as { detail: string }[];
    expect(plan.some(row => /COVERING INDEX/.test(row.detail))).toBeTrue();
  } finally { x.db.close(); }
});
test('SH6: final selected-file planning yields, even without an existing manifest', async () => {
  const x = fixture(); try {
    for (let i = 0; i < 70; i++) writeFileSync(join(x.root, `${i}.md`), 'text');
    let yields = 0; await planFileSourceReconciliation(x.db, x.root, x.scope, { yieldTurn: async () => { yields++; } });
    expect(yields).toBeGreaterThan(0);
  } finally { x.db.close(); }
});
test('§11 item 6: the legacy-manifest loop yields on elapsed time, not only every 64 files', async () => {
  // Ten legacy manifests whose files are gone: ten removals, far fewer than the 64-file count yield.
  for (const slow of [true, false]) {
    const x = fixture(); try {
      for (let i = 0; i < 10; i++) { writeFileSync(join(x.root, `${i}.md`), 'text'); x.run(`${i}.md`); }
      for (let i = 0; i < 10; i++) rmSync(join(x.root, `${i}.md`));
      // A removal that takes 150 ms of the loop's clock (a large legacy file on a database with vectors), or none.
      let clock = 0;
      const familyOps: FileSourceFamilyOps = { remove() { if (slow) clock += 150; return { removed: 0, pending: false }; }, cleanup() { return { removed: 0, pending: false }; } };
      let yields = 0;
      const plan = await planFileSourceReconciliation(x.db, x.root, x.scope, { familyOps, now: () => clock, yieldTurn: async () => { yields++; } });
      expect(plan.removed_from_index.manifests).toBe(10);
      // Slow removals: a yield after each one (each passes the 100 ms budget). Fast ones (the confusable control): none.
      expect([slow, yields]).toEqual([slow, slow ? 10 : 0]);
    } finally { x.db.close(); }
  }
});
test('SH7/8: cleanup diagnostic changes one JSON field, and normal pending has no access remedy', () => {
  const x = fixture(); try {
    const before = readFileSourceReceipt(x.db)!; markFileVectorCleanup(x.db, true); const after = readFileSourceReceipt(x.db)!;
    expect(after.policy_fingerprint).toBe(before.policy_fingerprint); expect(after.layout_generation).toBe(before.layout_generation);
    expect(after.vector_cleanup_pending).toBeTrue(); expect(fileIndexStatus(x.db).switch_deferral).toBeUndefined();
  } finally { x.db.close(); }
});
test('R1: unchanged startup takes no per-manifest or attach write locks', async () => {
  const x = fixture(); try {
    for (const name of ['a.md', 'b.md', 'c.md']) { writeFileSync(join(x.root, name), 'text'); x.run(name); }
    publishFileSourceScan(x.db, x.token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {}, selected_files: 3 });
    expect(publishFileSourceReady(x.db, x.token)).toBeTrue();
    const spy = spyOn(x.db, 'transaction');
    try {
      const plan = await planFileSourceReconciliation(x.db, x.root, x.scope);
      expect(plan.paths).toEqual([]); expect(spy).toHaveBeenCalledTimes(1); // scan receipt only
    } finally { spy.mockRestore(); }
  } finally { x.db.close(); }
});
