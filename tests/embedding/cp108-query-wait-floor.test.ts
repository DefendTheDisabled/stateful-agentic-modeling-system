/**
 * CP-stm-108 field fix (ISC 16072): the 8B's foreground query wait keeps nomic's wall-clock tolerance (2,024 ms).
 * The incumbent formula (200 ms + one U=1 chunk, 488) gave the 8B 688 ms, and N+2's field misses were answered queries
 * expired by ordinary contention. Nomic and every other row keep the formula exactly.
 */
import { expect, test } from 'bun:test';
import { BINDING_COSTS, NOMIC_QUERY_TOLERANCE_MS } from '../../src/embedding/binding-cost.js';
import { BrokerQueue } from '../../src/embedding/broker/queue.js';
import { EMBEDDING_DOCUMENT_TIMEOUT_MS, EMBEDDING_QUERY_TIMEOUT_MS } from '../../src/constants.js';
import { LARGEST_CLIENT_WIRE_BUDGET_MS, admissionDeadlineMs, backgroundBudgetMs, chunkItemsFor, chunkWorstMs,
  foregroundBudgetMs } from '../../src/embedding/broker/constants.js';

const EIGHT_B = ['llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0'];

test('the 8B query wait equals nomic GPU\'s incumbent query wait, and the constant is that formula', () => {
  expect(NOMIC_QUERY_TOLERANCE_MS).toBe(EMBEDDING_QUERY_TIMEOUT_MS + chunkWorstMs('webgpu/fp16'));
  for (const binding of EIGHT_B) expect(foregroundBudgetMs('query', 1, binding)).toBe(NOMIC_QUERY_TOLERANCE_MS);
});

test('nomic and every row without a floor keep the formula; no other kind or budget moves', () => {
  expect(foregroundBudgetMs('query', 1, 'webgpu/fp16')).toBe(2_024);
  expect(foregroundBudgetMs('query', 1, 'cpu/q8')).toBe(14_600);
  for (const row of BINDING_COSTS) {
    if (!EIGHT_B.includes(row.binding)) {
      expect(row.queryWaitFloorMs).toBeUndefined();
      expect(foregroundBudgetMs('query', 1, row.binding)).toBe(EMBEDDING_QUERY_TIMEOUT_MS + chunkWorstMs(row.binding));
    }
    // The floor is query-only: documents and batches keep their formula on every row, the 8B included.
    expect(foregroundBudgetMs('document', 1, row.binding)).toBe(Math.min(EMBEDDING_DOCUMENT_TIMEOUT_MS + chunkWorstMs(row.binding), 120_000));
  }
  expect(foregroundBudgetMs('document', 1, 'llamacpp-cuda/q8_0')).toBe(2_488);
  expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74_000);
});

/** An 8B query queued behind one in-flight background text and three foreground write embeds (field episode, 18:36). */
function queryBehindPeers(queryBudgetMs: number): 'served' | 'expired' {
  const binding = 'llamacpp-cuda/q8_0', textMs = 325, v = new Float32Array([1]);
  const queue = new BrokerQueue({ globalCap: 8, perConnectionCap: 4, foregroundReservation: 1,
    foregroundRunBeforeBackground: 8, chunkItemsFor: cls => chunkItemsFor(binding, cls) });
  const bg = backgroundBudgetMs('document', 1, binding), doc = foregroundBudgetMs('document', 1, binding);
  queue.admit({ parentId: 'fill', connectionId: 'fills', serviceClass: 'background', itemCount: 1,
    expiresAt: admissionDeadlineMs('background', 0, bg), computeBudgetMs: bg });
  expect(queue.selectNext(0).dispatch?.parentId).toBe('fill');
  for (const id of ['w1', 'w2', 'w3']) queue.admit({ parentId: id, connectionId: 'writes', serviceClass: 'foreground', itemCount: 1,
    expiresAt: admissionDeadlineMs('foreground', 0, doc), computeBudgetMs: doc });
  queue.admit({ parentId: 'query', connectionId: 'search', serviceClass: 'foreground', itemCount: 1,
    expiresAt: admissionDeadlineMs('foreground', 0, queryBudgetMs), computeBudgetMs: queryBudgetMs });
  let now = textMs, running = 'fill';
  for (;;) {
    queue.chunkSucceeded(running, [v]);
    const next = queue.selectNext(now);
    if (next.expired.some(parent => parent.parentId === 'query')) return 'expired';
    if (next.dispatch?.parentId === 'query') return 'served';
    if (!next.dispatch) throw new Error('queue drained without the query');
    running = next.dispatch.parentId; now += textMs;
  }
}

test('an 8B query behind a fill text and three write embeds is served at the floor; the old 688 ms wait expires it', () => {
  expect(queryBehindPeers(foregroundBudgetMs('query', 1, 'llamacpp-cuda/q8_0'))).toBe('served');
  // Confusable control through the same path: the incumbent formula's 688 ms.
  expect(queryBehindPeers(EMBEDDING_QUERY_TIMEOUT_MS + chunkWorstMs('llamacpp-cuda/q8_0'))).toBe('expired');
});
