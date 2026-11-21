/**
 * Release item L, K-02 (design review 66ec0f37f; design fad2a8beb, session 2's answer ISC 20347):
 * the file index refuses to read a source over file_index_max_bytes and records it as omitted.
 * The old chunks of an omitted file are hidden (layout_version=0), not deleted: they reach neither search arm,
 * no embedding claim and no coverage count, and a re-admission reuses them.
 * New symbols are imported dynamically so a base run fails per assertion, not at module link time.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { processFile, backfillFileEmbeddings } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceScan, publishFileSourceReady, fileSourceState, type FileProducerToken } from '../../src/files/source-state.js';
import { fileSourceReadContext } from '../../src/files/source-read.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';
import { planFileSourceReconciliation } from '../../src/files/reconcile.js';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { consumerRowsSql } from '../../src/embedding/space-families.js';
import { embeddingDrainWork } from '../../src/lifecycle/embedding-recovery.js';
import { resolveConfigDetailed } from '../../src/plugin/config.js';
import { AttributedMockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const LIMIT = 128 * 1024; // small fixtures; LIMIT - 16 KiB stays above the 64 KiB clamp
const big = (marker: string, bytes = LIMIT + 4096) => {
  const line = `${marker} filler line for an over-limit source file.\n`;
  return `# Big\n${line.repeat(Math.ceil(bytes / line.length))}`;
};
const QUERY = 'unshared vocabulary';
function unitVector(cosine: number): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = cosine; vector[1] = Math.sqrt(1 - cosine * cosine);
  return vector;
}

let db: Database, root: string, scope: FileScope, token: FileProducerToken, vecAvailable: boolean;
const run = (name: string, options: Parameters<typeof processFile>[7] = {}, useScope = scope) => processFile(db, root, name,
  useScope.config.file_category_suffixes, useScope.config.file_authority_patterns, [], null, { scope: useScope, producer: token, ...options });
const manifest = (path: string) => db.query<{ id: number; index_status: string; error_message: string | null; layout_version: number;
  source_revision: number; scope_generation: number }, [string]>('SELECT * FROM project_file_manifest WHERE file_path=?').get(path);
const chunkIds = (path: string) => db.query<{ id: number }, [string]>(`SELECT f.id FROM project_files f JOIN project_file_manifest m
  ON m.id=f.file_id WHERE m.file_path=? ORDER BY f.id`).all(path).map(row => row.id);
function ready() {
  publishFileSourceScan(db, token, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  expect(publishFileSourceReady(db, token)).toBeTrue();
}

beforeEach(() => {
  ({ db, vecAvailable } = createTestDb());
  root = createIsolatedTestDir('k02-size-');
  scope = new FileScope({ file_index_max_bytes: LIMIT });
  token = attachFileProducer(db, scope, { startup: true });
});
afterEach(() => { cleanupDb(db); });

describe('K-02 source-size admission', () => {
  test('an over-limit file is recorded as omitted before any read, as a size omission rather than an exception', () => {
    writeFileSync(join(root, 'small.md'), '# Small\nunder the limit\n');
    writeFileSync(join(root, 'big.md'), big('alpha'));
    let reads = 0;
    expect(run('small.md').outcome).toBe('indexed');
    expect(run('big.md', { readBytes: (path: string) => { reads++; return readFileSync(path); } }).outcome).toBe('error');
    expect(reads).toBe(0); // gated on the stat, before the read and before the unchanged shortcut
    expect(chunkIds('big.md')).toEqual([]);
    const row = manifest('big.md')!;
    expect(row.layout_version).toBe(0);
    const error = JSON.parse(row.error_message!);
    expect(error).toMatchObject({ v: 1, kind: 'size', code: 'source_too_large', limit: LIMIT, revision: row.source_revision,
      stat: [statSync(join(root, 'big.md')).mtimeMs, statSync(join(root, 'big.md')).size], hash: null });
    ready();
    const state = fileSourceState(db);
    expect(state).toMatchObject({ state: 'ready', exception_files: 0, oversize_files: 1, unclassified_errors: 0,
      legacy_files: 0, exception_bound_ok: true });
    expect(fileSourceReadContext(db).qualification).toMatchObject({ phase: 'ready', incomplete_source: true, oversize_files: 1,
      exception_files: 0, note: expect.stringContaining('larger than the file index\'s size limit') });
    // Re-review L-02.S3: the cap a status shows is labelled as this window's own; without own config there is none.
    const own = fileIndexStatus(db, scope.config), foreign = fileIndexStatus(db);
    expect(own).toMatchObject({ oversize_files: 1, this_window_max_source_bytes: LIMIT });
    expect(own.max_source_bytes).toBeUndefined();
    expect(foreign.oversize_files).toBe(1);
    expect(foreign.this_window_max_source_bytes).toBeUndefined();
  });

  test('a repeated look at an unchanged omitted file writes nothing', () => {
    writeFileSync(join(root, 'big.md'), big('alpha'));
    expect(run('big.md').outcome).toBe('error');
    const first = manifest('big.md')!;
    expect(run('big.md').outcome).toBe('error');
    expect(manifest('big.md')!.source_revision).toBe(first.source_revision);
  });

  test('a file that grows past the limit after its stat is omitted from the bounded read', async () => {
    const { readSourceBytes } = await import('../../src/files/indexer.js') as Record<string, any>;
    expect(typeof readSourceBytes).toBe('function');
    writeFileSync(join(root, 'grows.md'), '# Grows\nsmall at stat time\n');
    let seen = -1;
    const outcome = run('grows.md', { readBytes: (path: string, max: number) => {
      appendFileSync(path, big('omega')); // the writer outruns the indexer between stat and read
      const bytes = readSourceBytes(path, max); seen = bytes.length; return bytes;
    } }).outcome;
    expect(seen).toBe(LIMIT + 1); // never more than one limit's worth in memory
    expect(outcome).toBe('error');
    expect(JSON.parse(manifest('grows.md')!.error_message!)).toMatchObject({ kind: 'size', stat: [expect.any(Number), statSync(join(root, 'grows.md')).size] });
    expect(chunkIds('grows.md')).toEqual([]);
  });

  test('old chunks of a file that grows over the limit are hidden, not deleted: no search arm, claim or coverage', async () => {
    if (!vecAvailable) throw new Error('K-02 hidden-chunk test requires sqlite-vec');
    const { claimablePendingFileCount, FILE_VALID_SPAN_SQL } = await import('../../src/core/file-layout-schema.js') as Record<string, any>;
    expect(typeof claimablePendingFileCount).toBe('function');
    writeFileSync(join(root, 'big.md'), '# Big\nalpha quagga\n');
    writeFileSync(join(root, 'other.md'), '# Other\nbeta quagga\n');
    expect(run('big.md').outcome).toBe('indexed');
    expect(run('other.md').outcome).toBe('indexed');
    ready();
    const [bigChunk] = chunkIds('big.md'), [otherChunk] = chunkIds('other.md');
    for (const [id, cosine] of [[bigChunk!, 0.99], [otherChunk!, 0.5]] as const) {
      db.query('INSERT INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)').run(id, unitVector(cosine));
      db.query("UPDATE project_files SET embedding_status='complete' WHERE id=?").run(id);
    }
    attestTestVectors(db, 'vec_project_files', [bigChunk!, otherChunk!]);
    const provider = new AttributedMockEmbeddingProvider();
    provider.registerQueryEmbedding(QUERY, unitVector(1));
    const search = async (query: string) => (await executeFileSearchAsync(db, { query }, provider, 'k02')).results.map(row => row.file_path);
    // Positive controls before the growth: the keyword arm and the meaning arm both reach big.md.
    expect(await search('quagga')).toContain('big.md');
    expect((await search(QUERY))[0]).toBe('big.md');
    const coverage = () => new Set(db.query<{ rowid: number }, []>(consumerRowsSql('files', false)).all().map(row => row.rowid));
    expect(coverage().has(bigChunk!)).toBeTrue();

    writeFileSync(join(root, 'big.md'), big('quagga')); // grows past the limit; its new text matches too
    expect(run('big.md').outcome).toBe('error');
    expect(chunkIds('big.md')).toEqual([bigChunk!]); // retained, not deleted
    expect(db.query('SELECT rowid FROM vec_project_files WHERE rowid=?').get(bigChunk!)).toEqual({ rowid: bigChunk! });
    expect(await search('quagga')).toEqual(['other.md']); // keyword arm
    expect(await search(QUERY)).toEqual(['other.md']); // meaning arm
    expect(coverage().has(bigChunk!)).toBeFalse();
    expect(coverage().has(otherChunk!)).toBeTrue();
    // Claims: a hidden pending row is neither claimed nor counted; a current pending row is both (control).
    db.query("UPDATE project_files SET embedding_status='pending' WHERE id IN (?, ?)").run(bigChunk!, otherChunk!);
    expect(claimablePendingFileCount(db)).toBe(1);
    // Re-review L-02.S1: the generation and the counts are read by one statement, so from one snapshot.
    let statements = 0;
    const counted = new Proxy(db, { get(target, property) {
      if (property === 'query' || property === 'prepare') return (sql: string) => { statements++; return target.query(sql); };
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(claimablePendingFileCount(counted)).toBe(1);
    expect(statements).toBe(1);
    // Oracle: the backfill claim's own row predicate, written as the direct join the cheap form replaces.
    const direct = () => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM project_files WHERE embedding_status='pending'
      AND ${FILE_VALID_SPAN_SQL} AND file_id IN (SELECT id FROM project_file_manifest
      WHERE layout_version=2 AND scope_generation=(SELECT json_extract(value,'$.scope_generation') FROM project_meta
      WHERE key='file_index_source_state'))`).get()!.n;
    expect(claimablePendingFileCount(db)).toBe(direct());
    expect(embeddingDrainWork(db, provider).files).toBe(1);
    await backfillFileEmbeddings(db, provider);
    const status = (id: number) => db.query<{ s: string }, [number]>('SELECT embedding_status AS s FROM project_files WHERE id=?').get(id)!.s;
    expect(status(bigChunk!)).toBe('pending');
    expect(status(otherChunk!)).not.toBe('pending');
    expect(embeddingDrainWork(db, provider).files).toBe(0);
    expect(claimablePendingFileCount(db)).toBe(direct());
    expect(fileSourceState(db)).toMatchObject({ state: 'ready', oversize_files: 1, exception_files: 0, exception_bound_ok: true });
    // The other non-current shapes: a stale scope generation (still layout 2) and a manifest downgraded by its guard
    // trigger after a chunk lost its span; a current file is the control.
    for (const name of ['stale.md', 'edited.md', 'fresh.md']) {
      writeFileSync(join(root, name), `# ${name}\ngamma kiwi ${name}\n`);
      expect(run(name).outcome).toBe('indexed');
    }
    db.query(`UPDATE project_file_manifest SET scope_generation=scope_generation+1, source_revision=source_revision+1
      WHERE file_path='stale.md'`).run();
    expect(manifest('stale.md')!.layout_version).toBe(2);
    db.query('UPDATE project_files SET source_start_utf16=NULL, source_end_utf16=NULL WHERE id=?').run(chunkIds('edited.md')[0]!);
    expect(manifest('edited.md')!.layout_version).toBe(0);
    expect(direct()).toBe(chunkIds('fresh.md').length);
    expect(claimablePendingFileCount(db)).toBe(direct());
    for (const name of ['stale.md', 'edited.md', 'fresh.md']) db.query('DELETE FROM project_files WHERE file_id=?').run(manifest(name)!.id);
    // Without a source receipt nothing is claimable, and nothing is counted.
    db.query("UPDATE project_files SET embedding_status='pending' WHERE id=?").run(otherChunk!);
    expect(claimablePendingFileCount(db)).toBe(1);
    db.query("DELETE FROM project_meta WHERE key='file_index_source_state'").run();
    expect(claimablePendingFileCount(db)).toBe(0);
    expect(direct()).toBe(0);
  });

  test('a file that shrinks back under the limit is re-admitted and reuses its old chunks', () => {
    const original = '# Big\nalpha quagga\n';
    writeFileSync(join(root, 'big.md'), original);
    expect(run('big.md').outcome).toBe('indexed');
    const before = chunkIds('big.md');
    writeFileSync(join(root, 'big.md'), big('alpha'));
    expect(run('big.md').outcome).toBe('error');
    writeFileSync(join(root, 'big.md'), original);
    const again = run('big.md');
    expect(again).toMatchObject({ outcome: 'indexed', inserted: 0, reused: before.length, deleted: 0 });
    expect(chunkIds('big.md')).toEqual(before);
    expect(manifest('big.md')).toMatchObject({ index_status: 'indexed', error_message: null, layout_version: 2 });
  });

  test('the planner keeps an unchanged omission terminal, re-admits it under a raised limit, and re-checks an indexed file under a lowered one', async () => {
    writeFileSync(join(root, 'big.md'), big('alpha'));
    writeFileSync(join(root, 'mid.md'), big('mid', LIMIT - 8192)); // under the test limit
    expect(run('big.md').outcome).toBe('error');
    expect(run('mid.md').outcome).toBe('indexed');
    ready();
    expect((await planFileSourceReconciliation(db, root, scope)).paths).toEqual([]);
    const raised = new FileScope({ file_index_max_bytes: 1024 * 1024 });
    expect(raised.fingerprint).toBe(scope.fingerprint); // the limit is not part of the scope fingerprint: no re-plan
    expect((await planFileSourceReconciliation(db, root, raised)).paths).toEqual(['big.md']);
    expect(run('big.md', {}, raised).outcome).toBe('indexed');
    const lowered = new FileScope({ file_index_max_bytes: LIMIT });
    const tighter = new FileScope({ file_index_max_bytes: LIMIT - 16384 });
    expect((await planFileSourceReconciliation(db, root, lowered)).paths).toEqual(['big.md']);
    expect((await planFileSourceReconciliation(db, root, tighter)).paths).toEqual(['big.md', 'mid.md']);
  });

  // Review L-02.1: a decode error kept the earlier certified chunks; under a lowered limit it must not stay terminal.
  test('the planner re-queues an unchanged decode error once the file is over the limit; the omission then hides its kept chunks', async () => {
    writeFileSync(join(root, 'bad.md'), '# Bad\nalpha quagga\n');
    expect(run('bad.md').outcome).toBe('indexed');
    const kept = chunkIds('bad.md');
    writeFileSync(join(root, 'bad.md'), `# Bad\n${'x'.repeat(80 * 1024)}\0\n`); // under LIMIT, over the 64 KiB floor
    expect(run('bad.md').outcome).toBe('error');
    expect(JSON.parse(manifest('bad.md')!.error_message!).kind).toBe('decode');
    expect(chunkIds('bad.md')).toEqual(kept);
    expect((await planFileSourceReconciliation(db, root, scope)).paths).toEqual([]); // within the limit: terminal (control)
    const tighter = new FileScope({ file_index_max_bytes: 64 * 1024 });
    expect((await planFileSourceReconciliation(db, root, tighter)).paths).toEqual(['bad.md']);
    expect(run('bad.md', {}, tighter).outcome).toBe('error');
    expect(manifest('bad.md')!.layout_version).toBe(0);
    expect(JSON.parse(manifest('bad.md')!.error_message!).kind).toBe('size');
    expect(chunkIds('bad.md')).toEqual(kept); // hidden, not deleted
  });

  // Review L-02.1: an omission keeps the last indexed stat in file_mtime/file_size; a file restored with exactly that stat
  // must still be re-admitted by the rename reconcile, which compares the stat the omission recorded instead.
  test('the directory reconcile queues an omitted file restored with its earlier stat, and skips an unchanged omission', async () => {
    const { FileWatcher } = await import('../../src/files/watcher.js');
    const seconds = 1_760_000_000;
    const at = (name: string, text: string, s: number) => { writeFileSync(join(root, name), text); utimesSync(join(root, name), s, s); };
    at('r.md', '# R\nrestored text\n', seconds);
    at('big.md', big('alpha'), seconds);
    expect(run('r.md').outcome).toBe('indexed');
    expect(run('big.md').outcome).toBe('error');
    at('r.md', big('beta'), seconds + 60);
    expect(run('r.md').outcome).toBe('error');
    at('r.md', '# R\nrestored text\n', seconds); // the backup restore: the earlier good stat exactly
    const watcher = new FileWatcher({ db, projectPath: root, excludePatterns: [], includePatterns: ['**/*.md'], codeExtensions: [],
      debounceMs: 1, embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {}, renameReconcile: true, scope });
    try {
      (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.r.md.tmp', 'rename');
      await Bun.sleep(5);
      watcher.processQuietFiles();
      expect(watcher.lastReconcileTick.directories).toBe(1);
      const queued = [...(watcher as unknown as { dirtyFiles: Map<string, unknown> }).dirtyFiles.keys()];
      expect(queued).toEqual(['r.md']); // big.md is unchanged and still over the limit
    } finally { watcher.stop(); }
  });

  // Re-review MUST 1: a later error (here an access error while the file is still over the cap) must not undo the
  // omission: before the first reconcile the legacy arm would admit the retained chunks, and the rename reconcile would
  // judge the row by its old indexed stat.
  test('a later access error keeps the omission: no legacy hit, and a restore to the earlier stat is still re-admitted', async () => {
    if (!vecAvailable) throw new Error('K-02 legacy-arm test requires sqlite-vec');
    const seconds = 1_760_000_000;
    const at = (name: string, text: string, s: number) => { writeFileSync(join(root, name), text); utimesSync(join(root, name), s, s); };
    const original = '# Big\nalpha quagga\n';
    at('big.md', original, seconds); at('other.md', '# Other\nbeta quagga\n', seconds); at('same.md', '# Same\nunchanged\n', seconds);
    for (const name of ['big.md', 'other.md', 'same.md']) expect(run(name).outcome).toBe('indexed');
    at('big.md', big('alpha'), seconds + 60);
    expect(run('big.md').outcome).toBe('error');
    expect(fileSourceState(db).first_reconciled).toBeFalse(); // the legacy read arm is in force
    const denied = () => { throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' }); };
    const inspect = spyOn(scope, 'inspect').mockImplementation(denied);
    try {
      expect(run('big.md').outcome).toBe('error');
      expect(run('other.md').outcome).toBe('error'); // confusable negative: an ordinary file records the access error
    } finally { inspect.mockRestore(); }
    expect(JSON.parse(manifest('big.md')!.error_message!).kind).toBe('size');
    expect(JSON.parse(manifest('other.md')!.error_message!).kind).toBe('access');
    const provider = new AttributedMockEmbeddingProvider();
    const hits = (await executeFileSearchAsync(db, { query: 'quagga' }, provider, 'k02')).results.map(row => row.file_path);
    expect(hits).not.toContain('big.md');
    at('big.md', original, seconds); // the backup restore: the earlier good stat exactly
    const { FileWatcher } = await import('../../src/files/watcher.js');
    const watcher = new FileWatcher({ db, projectPath: root, excludePatterns: [], includePatterns: ['**/*.md'], codeExtensions: [],
      debounceMs: 1, embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {}, renameReconcile: true, scope });
    try {
      (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.big.md.tmp', 'rename');
      await Bun.sleep(5);
      watcher.processQuietFiles();
      const queued = [...(watcher as unknown as { dirtyFiles: Map<string, unknown> }).dirtyFiles.keys()].sort();
      // big.md (omitted) and other.md (an error row: its old indexed stat is not trusted) are queued; same.md is not.
      expect(queued).toEqual(['big.md', 'other.md']);
    } finally { watcher.stop(); }
  });

  // Re-review round 3, item 1: the planner's unresolved-scope restamp is the other error-recording path; it goes
  // through the same precedence rule (sourceErrorRecord) as processFile's.
  test('an unreadable subtree at startup keeps an omission inside it; an ordinary file there records the unresolved scope', async () => {
    if (!vecAvailable) throw new Error('K-02 legacy-arm test requires sqlite-vec');
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub/big.md'), '# Big\nalpha quagga\n'); writeFileSync(join(root, 'sub/other.md'), '# Other\nbeta\n');
    expect(run('sub/big.md').outcome).toBe('indexed'); expect(run('sub/other.md').outcome).toBe('indexed');
    writeFileSync(join(root, 'sub/big.md'), big('alpha'));
    expect(run('sub/big.md').outcome).toBe('error');
    expect(fileSourceState(db).first_reconciled).toBeFalse(); // the legacy read arm is in force
    const readDirectory = (path: string) => {
      if (path.replaceAll('\\', '/').endsWith('/sub')) throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      return readdirSync(path, { withFileTypes: true });
    };
    const plan = await planFileSourceReconciliation(db, root, scope, { readDirectory } as never);
    expect(plan.unresolved.map(item => item.path)).toEqual(['sub']);
    expect(JSON.parse(manifest('sub/big.md')!.error_message!)).toMatchObject({ kind: 'size', revision: manifest('sub/big.md')!.source_revision });
    expect(JSON.parse(manifest('sub/other.md')!.error_message!)).toMatchObject({ kind: 'access', code: 'unresolved_scope' });
    const hits = (await executeFileSearchAsync(db, { query: 'quagga' }, new AttributedMockEmbeddingProvider(), 'k02')).results.map(row => row.file_path);
    expect(hits).not.toContain('sub/big.md');
  });

  // Re-review round 3, item 2: only certified indexed rows and validated terminal records may skip the rename
  // reconcile. An access error never does, even with a matching stat: the file may have become readable.
  test('the rename reconcile requeues an access error whose stat matches; a terminal decode error with a matching stat is skipped', async () => {
    writeFileSync(join(root, 'new.md'), '# New\nreadable later\n');
    writeFileSync(join(root, 'bad.md'), `# Bad\n${'x'.repeat(1024)}\0\n`);
    writeFileSync(join(root, 'same.md'), '# Same\n');
    const denied = () => { throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' }); };
    expect(run('new.md', { readBytes: denied }).outcome).toBe('error'); // stat taken, then the read failed
    expect(JSON.parse(manifest('new.md')!.error_message!)).toMatchObject({ kind: 'access', stat: [expect.any(Number), expect.any(Number)] });
    expect(run('bad.md').outcome).toBe('error');
    expect(JSON.parse(manifest('bad.md')!.error_message!).kind).toBe('decode');
    expect(run('same.md').outcome).toBe('indexed');
    const { FileWatcher } = await import('../../src/files/watcher.js');
    const watcher = new FileWatcher({ db, projectPath: root, excludePatterns: [], includePatterns: ['**/*.md'], codeExtensions: [],
      debounceMs: 1, embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {}, renameReconcile: true, scope });
    try {
      (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.new.md.tmp', 'rename');
      await Bun.sleep(5);
      watcher.processQuietFiles();
      expect([...(watcher as unknown as { dirtyFiles: Map<string, unknown> }).dirtyFiles.keys()]).toEqual(['new.md']);
    } finally { watcher.stop(); }
  });

  test('file_index_max_bytes defaults to 4 MiB, is clamped, and is home-owned when the home contains its projects', () => {
    const home = createIsolatedTestDir('k02-home-'), project = createIsolatedTestDir('k02-project-');
    mkdirSync(join(home, 'opencode'), { recursive: true });
    const env = { XDG_CONFIG_HOME: home, OPENCODE_CONFIG_DIR: join(home, 'opencode') } as NodeJS.ProcessEnv;
    const resolve = (homeOnlyPaths: boolean) => resolveConfigDetailed(project, env, 'win32', { persist: false, homeOnlyPaths, sources: [], ignoredKeys: [] }).config;
    expect(resolve(false).file_index_max_bytes).toBe(4 * 1024 * 1024);
    writeFileSync(join(home, 'opencode', 'sams.json'), JSON.stringify({ file_index_max_bytes: 1024 * 1024 }));
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ file_index_max_bytes: 10 ** 12 }));
    expect(resolve(false).file_index_max_bytes).toBe(512 * 1024 * 1024); // project layer applies, clamped
    expect(resolve(true).file_index_max_bytes).toBe(1024 * 1024); // contained: the project cannot raise it
    writeFileSync(join(home, 'opencode', 'sams.json'), JSON.stringify({ file_index_max_bytes: 10 }));
    expect(resolve(true).file_index_max_bytes).toBe(64 * 1024);
  });
});
