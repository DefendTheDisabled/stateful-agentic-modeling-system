/**
 * CP-stm-111 v0.5.1 addendum: nomic drains refuse over-long inputs before inference and stay live.
 * Author: Partner-Opus 2026-10-28T07:05-05:00
 *
 * The fixture tokenizer (tests/fixtures/token-budget) is a 16-word BERT vocabulary with nomic's real limit, 2,048
 * tokens: one CJK ideograph is one token and one Hangul syllable three (NFD jamo), as in the real tokenizer. The
 * provider models the nomic worker: a batch holding any input over the limit yields no vector at all
 * (`model_unavailable`, all-or-none). On the pre-addendum drains the first file test stalls (rows after the
 * dense piece never embed); the transient test then marks nothing and still completes.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GPU_ATTR, WriterProvider, seedSession, seedState, status, unit, writerDb } from '../fixtures/cp106-writer-fixture.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { backfillFileEmbeddings, processFile } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../src/files/source-state.js';
import { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_CATEGORY_SUFFIXES, EMBEDDING_MAX_BATCH_SIZE } from '../../src/constants.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { embedPendingChunks } from '../../src/session/session-embeddings.js';
import { documentTokenBudget, useDocumentTokenBudgetRoot } from '../../src/embedding/token-budget.js';
import { unembeddableCounts } from '../../src/embedding/unembeddable.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';
import type { EmbeddingFailureClass } from '../../src/types.js';
import { BrokerEmbeddingProvider } from '../../src/embedding/broker/provider.js';
import type { BrokerClient, CallAttribution } from '../../src/embedding/broker/client.js';

const FIXTURE_CACHE = resolve(import.meta.dir, '../fixtures/token-budget');
/** Injected, never set through XDG_CACHE_HOME (CP-061 T-30: tests use DI, not protected environment values). */
const FIXTURE_MODELS = join(FIXTURE_CACHE, 'sams', 'models');
const cjk = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + (i % 3000))).join('');
/** 2,043 UTF-16 units, 2,049 tokens: one over. */
const DENSE = cjk(2043);
/** 2,042 units, exactly 2,048 tokens: the confusable that must embed. */
const AT_LIMIT = cjk(2042);
/** 2,047 units, 3,067 tokens, with a word that keyword search can find. */
const KOREAN = 'quokka ' + '한 '.repeat(1020);

/** The nomic worker, modelled at the provider boundary. */
class NomicLike extends WriterProvider {
  /** Texts that fail when sent alone, once each: GPU flakiness, not an over-long input. */
  flakyOnce = new Set<string>();
  /** The service is down: every call answers no vector with class `service`. */
  serviceDown = false;
  /** The service goes down after answering this many one-item calls with a vector. */
  downAfterSingles = Infinity;
  override async embedDocumentBatchAttributed(texts: string[]) {
    this.batchCalls.push([...texts]);
    const budget = documentTokenBudget(this)!;
    const flaky = texts.length === 1 && this.flakyOnce.delete(texts[0]!);
    const failed = this.serviceDown || flaky || texts.some(text => budget.count(text) > budget.limit)
      || texts.some(text => this.flakyOnce.has(text));
    const failureClass: EmbeddingFailureClass = this.serviceDown ? 'service' : 'model';
    if (!failed && texts.length === 1 && --this.downAfterSingles <= 0) this.serviceDown = true;
    return failed
      ? { vectors: texts.map(() => null), bindings: texts.map(() => null), attributions: texts.map(() => null), failureClass }
      : { vectors: texts.map(() => unit()), bindings: texts.map(() => GPU_ATTR.binding), attributions: texts.map(() => GPU_ATTR) };
  }
}

let db: Database, dir: string;
beforeEach(() => {
  useDocumentTokenBudgetRoot(FIXTURE_MODELS);
  db = writerDb();
  dir = createIsolatedTestDir('cp111-token-stall-');
});
afterEach(() => {
  db.close();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  useDocumentTokenBudgetRoot(null);
});

/** A READY CP-111 source built through the real producer; every file is one span (no headings, ≤2,048 units). */
function readySource(files: Record<string, string>): Map<string, number> {
  const scope = new FileScope({ file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS, file_index_code_extensions: [] });
  const producer = attachFileProducer(db, scope, { startup: true });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(dir, path), text);
    expect(processFile(db, dir, path, DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null,
      { scope, producer }).outcome).toBe('indexed');
  }
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  expect(publishFileSourceReady(db, producer)).toBe(true);
  const ids = new Map<string, number>();
  for (const path of Object.keys(files)) {
    const rows = db.query<{ id: number }, [string]>(`SELECT f.id FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id
      WHERE m.file_path=?`).all(path);
    expect(rows).toHaveLength(1);
    ids.set(path, rows[0]!.id);
  }
  return ids;
}

/** Drain as the recovery pump would, with a bound instead of the 10-minute due timer. */
async function drainFiles(provider: NomicLike, batch: number, passes = 8): Promise<void> {
  for (let i = 0; i < passes; i++) {
    await backfillFileEmbeddings(db, provider, batch);
    if (!db.query("SELECT 1 FROM project_files WHERE embedding_status='pending'").get()) return;
  }
}

describe('CP-111 v0.5.1: a dense piece no longer stalls the file fill', () => {
  test('a ≤2,048-unit, >2,048-token piece is refused before inference; every other piece embeds', async () => {
    const english = (n: number) => 'the drain row embeds '.repeat(Math.ceil(n / 21)).slice(0, n);
    const ids = readySource({ 's1.md': 'short one', 's2.md': 'short two', 's3.md': 'short three', 's4.md': 'short four',
      's5.md': 'short five', 'limit.md': AT_LIMIT, 'dense.md': DENSE, 'long1.md': english(2047), 'long2.md': english(2048) });
    expect(DENSE.length).toBeLessThanOrEqual(2048);
    expect(documentTokenBudget({ modelId: 'nomic-ai/nomic-embed-text-v1.5' })!.count(DENSE)).toBe(2049);
    expect(documentTokenBudget({ modelId: 'nomic-ai/nomic-embed-text-v1.5' })!.count(AT_LIMIT)).toBe(2048);

    const provider = new NomicLike();
    await drainFiles(provider, 4);

    for (const [path, id] of ids) expect([path, status(db, 'vec_project_files', id)]).toEqual([path, path === 'dense.md' ? 'failed' : 'complete']);
    // The over-long input never reached the model.
    expect(provider.batchCalls.flat()).not.toContain(DENSE);
    expect(unembeddableCounts(db, 'vec_project_files')).toEqual({ input_too_long: 1 });
    expect(fileIndexStatus(db).unembeddable_chunks).toEqual({ input_too_long: 1 });
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_project_files').get()!.n).toBe(ids.size - 1);
  });

  test('the refused piece stays in the keyword index; a later text change makes it eligible again', async () => {
    const ids = readySource({ 'ko.md': KOREAN, 'plain.md': 'plain words' });
    await drainFiles(new NomicLike(), 4);
    const ko = ids.get('ko.md')!;
    expect(status(db, 'vec_project_files', ko)).toBe('failed');
    expect(db.query<{ rowid: number }, []>("SELECT rowid FROM project_files_fts WHERE project_files_fts MATCH 'quokka'").all())
      .toEqual([{ rowid: ko }]);
    // A changed text is a new pending piece; the old mark no longer counts.
    const next = readySource({ 'ko.md': 'quokka in fewer words' }).get('ko.md')!;
    expect(status(db, 'vec_project_files', next)).toBe('pending');
    expect(unembeddableCounts(db, 'vec_project_files')).toEqual({ input_too_long: 0 });
  });
});

describe('CP-111 v0.5.1: failures without a confirmed over-limit keep CP-106 recovery', () => {
  test('a transient single-item failure is retried later and never marked unembeddable', async () => {
    const a = seedState(db, 'alpha entry').id, b = seedState(db, 'bravo entry').id, c = seedState(db, 'charlie entry').id;
    const provider = new NomicLike();
    provider.flakyOnce.add('bravo entry');

    expect(await backfillStateEntryEmbeddings(db, provider, 8)).toBe(2);
    // The batch failed as a whole, then each item alone: the flaky one goes back to the pool, unmarked.
    expect(provider.batchCalls.map(call => call.length)).toEqual([3, 1, 1, 1]);
    expect([status(db, 'vec_state_entries', a), status(db, 'vec_state_entries', b), status(db, 'vec_state_entries', c)])
      .toEqual(['complete', 'pending', 'complete']);
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 0 });

    expect(await backfillStateEntryEmbeddings(db, provider, 8)).toBe(1);
    expect(status(db, 'vec_state_entries', b)).toBe('complete');
  });

  test('a service failure releases every claim with one call: no item-by-item retry, nothing marked', async () => {
    const ids = [seedState(db, 'one').id, seedState(db, 'two').id];
    const provider = new NomicLike();
    provider.serviceDown = true;
    expect(await backfillStateEntryEmbeddings(db, provider, 8)).toBe(0);
    expect(provider.batchCalls).toHaveLength(1);
    expect(ids.map(id => status(db, 'vec_state_entries', id))).toEqual(['pending', 'pending']);
  });

  test('a service failure during the item-by-item retries keeps what was produced, returns the rest, marks nothing', async () => {
    const ids = ['alpha entry', 'bravo entry', 'charlie entry'].map(text => seedState(db, text).id);
    const provider = new NomicLike();
    provider.flakyOnce.add('charlie entry'); // the batch fails as a model failure
    provider.downAfterSingles = 1; // then the service goes away after the first item answered alone
    expect(await backfillStateEntryEmbeddings(db, provider, 8)).toBe(1);
    expect(provider.batchCalls.map(call => call.length)).toEqual([3, 1, 1]);
    expect(ids.map(id => status(db, 'vec_state_entries', id)).sort()).toEqual(['complete', 'pending', 'pending']);
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 0 });
  });

  test('real-time sessions: a service failure during the retries stops the drain; the later chunk is never sent', async () => {
    const n = EMBEDDING_MAX_BATCH_SIZE + 1;
    const ids = Array.from({ length: n }, (_, i) => seedSession(db, `session words ${i}`, i));
    const provider = new NomicLike();
    provider.flakyOnce.add('session words 5');
    provider.downAfterSingles = 1;
    expect(await embedPendingChunks(db, provider, n, undefined, { rowIds: ids })).toBe(1);
    // One batch, one produced item, one service failure; before the fix a fourth call sent the last chunk.
    expect(provider.batchCalls.map(call => call.length)).toEqual([EMBEDDING_MAX_BATCH_SIZE, 1, 1]);
    expect(provider.batchCalls.flat()).not.toContain(`session words ${n - 1}`);
    expect(ids.filter(id => status(db, 'vec_session_messages', id) === 'complete')).toHaveLength(1);
    expect(status(db, 'vec_session_messages', ids[n - 1]!)).toBe('pending');
  });
});

describe('CP-111 v0.5.1: the refusal record is disclosed truthfully', () => {
  const MARK = { reason: 'input_too_long', tokens: 3000, limit: 2048, recorded_at: '2026-10-28T00:00:00.000Z' };
  const setRecord = (value: string) => db.query(`INSERT INTO project_meta(key,value) VALUES ('embedding_unembeddable',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(value);

  test('a malformed record reads as unknown and cannot break a drain; the next mark keeps only well-formed marks', async () => {
    for (const value of ['[]', 'not json', '{"vec_state_entries":"broken"}', JSON.stringify({ constructor: { 1: MARK } }),
      JSON.stringify({ vec_state_entries: { 1: MARK, '01': MARK } })]) {
      setRecord(value);
      expect([value, unembeddableCounts(db, 'vec_state_entries')]).toEqual([value, 'unknown']);
    }
    // `constructor` is inherited, not a family: the drain's mark write must not take it to SQL.
    setRecord(JSON.stringify({ constructor: { 1: MARK } }));
    const dense = seedState(db, KOREAN).id, plain = seedState(db, 'plain entry').id;
    expect(await backfillStateEntryEmbeddings(db, new NomicLike(), 8)).toBe(1);
    expect([status(db, 'vec_state_entries', dense), status(db, 'vec_state_entries', plain)]).toEqual(['failed', 'complete']);
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 1 });
  });

  test('a superseded refused entry stays failed but leaves the current count, as it leaves the failed count', async () => {
    const dense = seedState(db, KOREAN).id;
    await backfillStateEntryEmbeddings(db, new NomicLike(), 8);
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 1 });
    db.query("UPDATE state_entries SET invalid_at=datetime('now') WHERE id=?").run(dense);
    expect(status(db, 'vec_state_entries', dense)).toBe('failed');
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 0 });
  });
});

describe('CP-111 v0.5.1: the broker provider classifies an all-null call', () => {
  function providerAnswering(failure: CallAttribution['failure'] | 'vector') {
    const client = {
      expectedProfile: () => ({ dimensions: 768 }), embeddingMode: 'gpu', runtimeDirectory: dir, lastProducedAttribution: null,
      async embed(request: { texts: string[] }, _events: unknown, attribution: CallAttribution) {
        if (failure === 'vector') { attribution.binding = 'webgpu/fp16'; attribution.attribution = GPU_ATTR; return request.texts.map(() => unit()); }
        if (failure) attribution.failure = failure;
        return request.texts.map(() => null);
      },
    };
    return new BrokerEmbeddingProvider(client as unknown as BrokerClient, 'background');
  }
  for (const [failure, expected] of [['model_unavailable', 'model'], ['timeout', 'service'], ['worker_failed', 'service'],
    ['unreachable', 'service'], [undefined, 'service']] as const) {
    test(`${failure ?? 'no answered request'} → ${expected}, on the batch and the one-item path`, async () => {
      const provider = providerAnswering(failure);
      expect((await provider.embedDocumentBatchAttributed(['a', 'b'])).failureClass).toBe(expected);
      expect((await provider.embedDocumentBatchAttributed(['a'])).failureClass).toBe(expected);
    });
  }
  test('a produced vector carries no failure class', async () => {
    expect((await providerAnswering('vector').embedDocumentBatchAttributed(['a', 'b'])).failureClass).toBeUndefined();
  });
});

describe('CP-111 v0.5.1: entries and sessions refuse the same way', () => {
  test('state entry: refused, marked, disclosed; neighbours embed', async () => {
    const dense = seedState(db, KOREAN).id, plain = seedState(db, 'plain entry').id;
    expect(await backfillStateEntryEmbeddings(db, new NomicLike(), 8)).toBe(1);
    expect([status(db, 'vec_state_entries', dense), status(db, 'vec_state_entries', plain)]).toEqual(['failed', 'complete']);
    expect(unembeddableCounts(db, 'vec_state_entries')).toEqual({ input_too_long: 1 });
  });

  test('session chunk: refused, marked, disclosed; neighbours embed', async () => {
    const dense = seedSession(db, KOREAN, 0), plain = seedSession(db, 'plain session words', 1);
    expect(await embedPendingChunks(db, new NomicLike(), 16)).toBe(1);
    expect([status(db, 'vec_session_messages', dense), status(db, 'vec_session_messages', plain)]).toEqual(['failed', 'complete']);
    expect(unembeddableCounts(db, 'vec_session_messages')).toEqual({ input_too_long: 1 });
  });

  test('another model is not budgeted here; an unreadable tokenizer refuses nothing', () => {
    expect(documentTokenBudget({ modelId: 'Qwen/Qwen3-Embedding-8B' })).toBeNull();
    useDocumentTokenBudgetRoot(join(FIXTURE_CACHE, 'absent'));
    expect(documentTokenBudget({ modelId: 'nomic-ai/nomic-embed-text-v1.5' })).toBeNull();
  });
});
