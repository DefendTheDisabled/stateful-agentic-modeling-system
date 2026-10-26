/** CP-stm-106 U6 F-C. Controlled-clock slow provider: no GPU, timers or timing measurement. */
import { expect, test } from 'bun:test';
import { BrokerQueue } from '../../src/embedding/broker/queue.js';
import { admissionDeadlineMs, backgroundBudgetMs, batchTimeoutMs, foregroundBudgetMs,
  LARGEST_CLIENT_WIRE_BUDGET_MS, BACKGROUND_CLIENT_WAIT_MS, PROFILE_BATCH_COST } from '../../src/embedding/broker/constants.js';
import { EMBEDDING_MAX_BATCH_SIZE } from '../../src/constants.js';

test('background batches have 15 s compute patience; interactive queries and writes are unchanged', () => {
  expect(batchTimeoutMs(32, 'webgpu/fp16')).toBe(3824);
  expect(backgroundBudgetMs('document_batch', 32, 'webgpu/fp16')).toBe(15000);
  expect(backgroundBudgetMs('document_batch', 128, 'cpu/q8')).toBe(59600);
  expect(foregroundBudgetMs('query', 1, 'webgpu/fp16')).toBe(2024);
  expect(foregroundBudgetMs('document', 1, 'webgpu/fp16')).toBe(3824);
  expect(backgroundBudgetMs('query', 1, 'webgpu/fp16')).toBe(200);
  expect(backgroundBudgetMs('document', 1, 'webgpu/fp16')).toBe(2000);
  expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74000);
  expect(BACKGROUND_CLIENT_WAIT_MS).toBeGreaterThan(15000);
});

test('largest wire budget covers both batch classes on every measured binding', () => {
  const budgets = [...PROFILE_BATCH_COST.keys()].flatMap(binding => [
    foregroundBudgetMs('query', 1, binding), foregroundBudgetMs('document', 1, binding),
    foregroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, binding),
    backgroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, binding),
  ]);
  expect(backgroundBudgetMs('document_batch', 1, 'webgpu/fp16')).toBe(15000);
  expect(backgroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, 'webgpu/fp16'))
    .toBeGreaterThan(foregroundBudgetMs('document_batch', EMBEDDING_MAX_BATCH_SIZE, 'webgpu/fp16'));
  expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(Math.max(...budgets));
  expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74000);
});

test('slow background provider completes between old and new limits; over-budget work still fails closed', () => {
  function run(budget: number, delay: number) {
    const q = new BrokerQueue({ globalCap: 4, foregroundReservation: 1, perConnectionCap: 3,
      foregroundRunBeforeBackground: 2, chunkItemsFor: () => 16 });
    expect(q.admit({ parentId: 'job', connectionId: 'fake-provider', serviceClass: 'background', itemCount: 32,
      expiresAt: admissionDeadlineMs('background', 0, budget), computeBudgetMs: budget }).admitted).toBe(true);
    expect(q.selectNext(0).dispatch?.count).toBe(16);
    const vectors = Array.from({ length: 16 }, () => new Float32Array([1]));
    expect(q.chunkSucceeded('job', vectors).kind).toBe('more');
    const next = q.selectNext(delay);
    if (!next.dispatch) return { expired: next.expired.map(row => row.reason), complete: false };
    return { expired: next.expired.map(row => row.reason), complete: q.chunkSucceeded('job', vectors).kind === 'complete' };
  }
  const old = batchTimeoutMs(32, 'webgpu/fp16'), current = backgroundBudgetMs('document_batch', 32, 'webgpu/fp16');
  expect(run(old, 5000)).toEqual({ expired: ['timeout'], complete: false });
  expect(run(current, 5000)).toEqual({ expired: [], complete: true });
  expect(run(current, 15001)).toEqual({ expired: ['timeout'], complete: false });
  expect(run(current, 5000)).toEqual({ expired: [], complete: true }); // next pass retries normally
});
