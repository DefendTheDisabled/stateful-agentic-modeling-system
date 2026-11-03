/** Public start/write consumers on both trees. Broker abandonment itself has separate real-client arms. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, uptime } from 'node:os';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { writeEntry } from '../../src/write/tools.js';
import { runMigrations } from '../../src/core/migrations.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import type { EmbeddingProvider, QueryEmbeddingMiss } from '../../src/types.js';
import { enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import * as operational from '../../src/core/embedding-operational-log.js';
import { fixture, seed, vector } from '../fixtures/cp084.js';
import { initialGenerations, writeGenerations } from '../../src/embedding/broker/failure-record.js';
import { storeVector } from '../../src/embedding/vector-space.js';

const T = '2026-10-25T09:00:00.000Z';
const opened: Database[] = [], lines: string[] = [];
let clock = Date.parse(T);
const attribution = { binding: 'webgpu/fp16', modelArtifactManifest: '1'.repeat(64), tokenizerArtifactManifest: '2'.repeat(64) };
beforeEach(() => {
  setSystemTime(new Date(T)); clock = Date.parse(T); resetEmbeddingHealthForTests(); lines.length = 0;
  operational.__setEmbeddingOplogSeamsForTests({ fileBytes: () => 0, ensureDir() {}, append: (_path, data) => { lines.push(data); }, now: () => clock });
});
afterEach(() => {
  operational.flushQueryEmbeddingMisses?.(); operational.__setEmbeddingOplogSeamsForTests(null);
  resetEmbeddingHealthForTests(); setSystemTime();
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* keep the assertion */ } }
});
function fresh(size = 35) {
  const { db } = fixture(); opened.push(db); expect(runMigrations(db).success).toBe(true);
  for (let n = 1; n <= size; n++) seed(db, n, { content: `navigation seed ${n}`, estimated_tokens: 4,
    created_at: '2026-10-01 00:00:00', modified_at: '2026-10-01 00:00:00' });
  return db;
}
function provider(detail: QueryEmbeddingMiss | 'healthy' | 'throw' = 'service_starting', root?: string) {
  const calls = { query: 0, document: 0 };
  const value: EmbeddingProvider = { modelId: EMBEDDING_MODEL_ID, dimensions: 768, embeddingMode: 'gpu',
    ...(root ? { brokerRuntimeDirectory: root } : {}),
    async embedQuery() { calls.query++; return detail === 'healthy' ? vector() : null; },
    async embedDocument() { calls.document++; return detail === 'healthy' ? vector() : null; },
    async embedQueryAttributed() {
      calls.query++; if (detail === 'throw') throw new Error('not a diagnostic payload');
      return detail === 'healthy' ? { vector: vector(), binding: 'webgpu/fp16', attribution }
        : { vector: null, binding: null, attribution: null, miss: detail };
    },
    async embedDocumentAttributed() {
      calls.document++;
      return detail === 'healthy' ? { vector: vector(), binding: 'webgpu/fp16', attribution }
        : { vector: null, binding: null, attribution: null, miss: detail === 'throw' ? 'refused' : detail };
    } };
  return { value, calls };
}
const start = (db: Database, value: EmbeddingProvider, budget = 8000) => getContext(db,
  { user_prompt: 'paraphrase with no shared seeded terms', max_tokens: 100_000 }, value, undefined, undefined,
  { ...CONFIG_DEFAULTS, index_token_budget: budget }, undefined, { roster: { status: 'known', agents: [] } });
const misses = () => lines.map(line => JSON.parse(line)).filter(line => line.event === 'query_embedding_missed');
function cover(db: Database, missing = 0, retained = false, match = true) {
  const rows = db.query<{ id: number; content: string }, []>('SELECT id,content FROM state_entries ORDER BY id').all();
  for (const [i, row] of rows.entries()) {
    if (i < missing && !retained) continue;
    expect(storeVector(db, { table: 'vec_state_entries', rowid: row.id, sourceText: row.content,
      vector: vector(match ? 1 : 0), attribution, path: 'scalar' })).toEqual({ stored: true });
    if (i < missing) db.query("UPDATE state_entries SET embedding_status='pending' WHERE id=?").run(row.id);
  }
}

test('G-START/G-QLAT slow establishment produces one dated frozen query-only notice and no realm episode', async () => {
  const db = fresh(), p = provider(), result = await start(db, p.value), text = formatStateBlock(result);
  expect(p.calls.query).toBe(1);
  expect(result.metadata.embedding_notice).toContain('opening message only');
  expect(result.metadata.embedding_notice).toMatch(/2026-10-25T\d\d:\d\d:\d\d[+-]\d\d:\d\d/);
  expect(text).toContain('does not update after session start');
  expect(text).toContain('sams_status shows the current');
  expect(result.metadata.index_tokens).toBeLessThanOrEqual(8000);
  expect(result.metadata.held_model_tokens).toBeGreaterThan(result.metadata.embedding_notice!.length / 4);
  expect(getEmbeddingAvailability().available).toBe(true);
  operational.flushQueryEmbeddingMisses?.(); expect(misses()).toMatchObject([{ kind: 'start', count: 1, detail: { service_starting: 1 } }]);
});
test('G-START caught inference exception is visible locally rather than silently disabling the match head', async () => {
  const result = await start(fresh(), provider('throw').value);
  expect(result.metadata.embedding_notice).toContain('refused');
  expect(getEmbeddingAvailability().available).toBe(true);
  operational.flushQueryEmbeddingMisses?.(); expect(misses()).toMatchObject([{ kind: 'start', count: 1, detail: { refused: 1 } }]);
  expect(lines.join('')).not.toContain('not a diagnostic payload');
});
test('G-START recovering/needs-attention notices are frozen at selection and point to current status', async () => {
  for (const failures of [1, 4]) {
    resetEmbeddingHealthForTests(); const root = mkdtempSync(join(tmpdir(), 'cp106-start-gpu-')), now = Date.now();
    writeGenerations(root, { ...initialGenerations(), generationsOpened: failures, generationsClosed: failures });
    writeFileSync(join(root, 'gpu-recovery'), JSON.stringify({ schema: 'sams.broker.gpu-recovery/1', consecutiveFailures: failures,
      incidentStartedAtMs: now - 900_000, lastFailureAtMs: now - 1_000, countedGeneration: failures,
      nextAttemptAtMs: now + 30_000, bootEpochMs: now - uptime() * 1_000 }), { mode: 0o600 });
    enterUnavailable('broker_unavailable', 7, 3);
    const result = await start(fresh(), provider('service_starting', root).value), frozen = formatStateBlock(result);
    expect(result.metadata.embedding_notice).toContain(failures === 1 ? 'retrying automatically' : 'needs attention');
    expect(frozen).toContain('does not update after session start');
    clock += 600_000; setSystemTime(new Date(clock));
    expect(formatStateBlock(result)).toBe(frozen);
  }
  operational.flushQueryEmbeddingMisses?.(); expect(misses()).toEqual([]); // already unavailable at call start
});
test('G-START healthy no-match, an empty pool and a disabled index never acquire an outage line', async () => {
  const db = fresh(), failed = await start(db, provider().value);
  expect(failed.metadata.embedding_notice).toContain('opening message only'); // discriminating positive
  const healthy = provider('healthy');
  cover(db, 0, false, false); // Full coverage, deliberately below the match gate: not a pending-only pool.
  const first = await start(db, healthy.value), again = await start(db, healthy.value);
  expect(first.metadata.embedding_notice).toBeUndefined(); expect(first.metadata.match_list_enabled).toBe(false);
  expect(formatStateBlock(first)).toBe(formatStateBlock(again));
  const emptyProvider = provider(); const empty = await start(fresh(0), emptyProvider.value);
  expect(emptyProvider.calls.query).toBe(0); expect(empty.metadata.embedding_notice).toBeUndefined();
  const disabledProvider = provider(); const disabled = await start(db, disabledProvider.value, 0);
  expect(disabledProvider.calls.query).toBe(0); expect(disabled.metadata.embedding_notice).toBeUndefined();
});
for (const retained of [false, true]) for (const missing of [0, 5, 10, 15]) {
  test(`U6 F-B lane ran: ${missing}% uncovered, ${retained ? 'retained stale vectors' : 'pending without vectors'}`, async () => {
    const db = fresh(100); cover(db, missing, retained);
    const p = provider('healthy'), result = await start(db, p.value);
    expect(p.calls.query).toBe(1); expect(result.metadata.scoring_mode).toBe('query_aware');
    if (missing < 10) expect(result.metadata.embedding_notice).toBeUndefined();
    else {
      expect(result.metadata.embedding_notice).toContain(`Meaning matching at session start covered ${100 - missing} of 100 listable entries; the other ${missing} have no usable vector and could not be listed as matches. sams_search can still find them by words.`);
      expect(result.metadata.embedding_notice).not.toMatch(/skipped|unavailable/);
    }
  });
}
test('U6 F-B pending-only pool ran with zero coverage, not an unavailable lane', async () => {
  const result = await start(fresh(100), provider('healthy').value);
  expect(result.metadata.scoring_mode).toBe('query_aware');
  expect(result.metadata.embedding_notice).toContain('covered 0 of 100 listable entries; the other 100 have no usable vector');
  expect(result.metadata.embedding_notice).not.toMatch(/skipped|unavailable/);
});
test('U6 F-B provider down keeps the actual skipped-lane notice', async () => {
  enterUnavailable('broker_unavailable', 7, 3);
  const result = await start(fresh(100), provider().value);
  expect(result.metadata.scoring_mode).toBe('base');
  expect(result.metadata.embedding_notice).toContain('was skipped (broker_unavailable:');
  expect(result.metadata.embedding_notice).toContain('similar-entries lane was unavailable');
});
for (const excluded of ['Session Performance', 'hidden profiles', 'held entries']) for (const missing of [0, 15]) {
  test(`U6 CU6-2 listable coverage excludes pending ${excluded}, with ${missing}% real uncovered`, async () => {
    const db = fresh(100); cover(db, missing);
    const fields = excluded === 'Session Performance' ? { type: 'agent_state', section: 'Session Performance/test' }
      : excluded === 'hidden profiles' ? { type: 'agent_state', section: 'Performance Patterns', subject_id: 'hidden-agent' }
        : { injection_priority: 'ALWAYS_LOADED' };
    for (let n = 101; n <= 125; n++) seed(db, n, { ...fields, content: `pending excluded ${n}`, estimated_tokens: 4,
      created_at: '2026-10-01 00:00:00', modified_at: '2026-10-01 00:00:00' });
    const result = await start(db, provider('healthy').value);
    if (missing === 0) expect(result.metadata.embedding_notice).toBeUndefined();
    else expect(result.metadata.embedding_notice).toContain('covered 85 of 100 listable entries; the other 15 have no usable vector');
  });
}
test('G-QLAT AUDN reports the document call miss without a second query embedding; hash/skip exceptions remain', async () => {
  const db = fresh(0), p = provider();
  const input = { type: 'observation' as const, content: 'a distinct document with its own meaningful explanation' };
  const result = await writeEntry(db, input, p.value);
  expect(result.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed', detail: 'service_starting' });
  expect(result.duplicate_check).toMatchObject({ route: 'hash_and_words' });
  expect(p.calls).toEqual({ query: 0, document: 1 });
  expect(getEmbeddingAvailability().available).toBe(true);
  const same = await writeEntry(db, input, p.value);
  expect(same.action).toBe('REINFORCE'); expect(p.calls.document).toBe(1);
  const skipped = await writeEntry(db, { ...input, content: 'different skipped duplicate check', skip_audn: true }, p.value);
  expect(skipped).not.toHaveProperty('duplicate_check'); expect(skipped).not.toHaveProperty('meaning_skipped');
  operational.flushQueryEmbeddingMisses?.(); expect(misses()).toMatchObject([{ kind: 'audn', count: 1 }]);
});
test('G-QLAT one-minute coalescing retains all 100 misses with closed histograms and no content', () => {
  expect(operational.recordQueryEmbeddingMiss).toBeFunction();
  for (let n = 0; n < 100; n++) operational.recordQueryEmbeddingMiss('sams_search', n % 2 ? 'service_starting' : 'queue_full', n % 2 ? 1_000 : 4_000);
  expect(misses()).toEqual([]);
  operational.flushQueryEmbeddingMisses();
  expect(misses()).toMatchObject([{ kind: 'sams_search', count: 100,
    detail: { service_starting: 50, queue_full: 50 }, waited: { '200ms-2s': 50, '2-10s': 50 } }]);
  expect(getEmbeddingAvailability().available).toBe(true);
  expect(Object.keys(misses()[0]).sort()).toEqual(['count', 'detail', 'event', 'kind', 'pid', 'ts', 'waited']);
});
