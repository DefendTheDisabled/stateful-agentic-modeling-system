/** CP-stm-093 B: pure deferred-pair controls, not actual Linux R/slot/process proof. */
import { expect, test } from 'bun:test';
import { afterEach } from 'bun:test';
import { getEmbeddingAvailability, registerToastAdapter, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { linuxStartupDetail } from '../../src/embedding/broker/custody-backend.js';
import { createRetryableBrokerProviders, type BrokerProviderFacade, type BrokerProviderPair } from '../../src/embedding/broker/provider.js';

const detail = linuxStartupDetail('linux_runtime_directory_unavailable', true);
afterEach(() => resetEmbeddingHealthForTests());
function targetPair(calls: string[] = []) {
  const vector = new Float32Array([1]);
  const scalar = { vector, binding: 'cpu/q8' as const };
  const batch = { vectors: [vector], bindings: ['cpu/q8' as const] };
  const facade = (serviceClass: 'foreground' | 'background'): BrokerProviderFacade => ({
    serviceClass, modelId: 'test-model', dimensions: 1,
    servedBinding: () => 'webgpu/fp16', // deliberately different: attribution may not be reconstructed from this
    async embedQuery() { calls.push(serviceClass); return vector; },
    async embedQueryAttributed() { calls.push(serviceClass); return scalar; },
    async embedDocument() { calls.push(serviceClass); return vector; },
    async embedDocumentAttributed() { calls.push(serviceClass); return scalar; },
    async embedDocumentBatch() { calls.push(serviceClass); return batch.vectors; },
    async embedDocumentBatchAttributed() { calls.push(serviceClass); return batch; },
  });
  const pair: BrokerProviderPair = { foreground: facade('foreground'), background: facade('background') };
  return { pair, scalar, batch };
}
test('empty batches are vacuous; both classes share one in-flight attempt and exact attributed objects', async () => {
  const calls: string[] = [], target = targetPair(calls);
  let attempts = 0;
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    compose() { attempts++; return { kind: 'ready', providers: target.pair }; } });
  expect(await pair.foreground.embedDocumentBatchAttributed([])).toEqual({ vectors: [], bindings: [] });
  expect(attempts).toBe(0);
  const [one, batch] = await Promise.all([pair.foreground.embedDocumentAttributed('x'), pair.background.embedDocumentBatchAttributed(['y'])]);
  expect(attempts).toBe(1); expect(one).toBe(target.scalar); expect(batch).toBe(target.batch);
  expect(one.binding).toBe('cpu/q8'); expect(pair.foreground.servedBinding()).toBe('webgpu/fp16');
  expect(calls.sort()).toEqual(['background', 'foreground']);
  expect(pair.foreground.startup_detail).toBeUndefined();
});
test('3872: pre-slot failure and its warning stay with this project, not the global realm', async () => {
  let globalNotices = 0;
  registerToastAdapter(() => { globalNotices++; }); // represents the OTHER project's registered adapter
  const localNotices: string[] = [];
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    onLocalNotice: kind => { localNotices.push(kind); }, compose: () => ({ kind: 'retry', detail }) });
  expect(await pair.foreground.embedQuery('a')).toBeNull();
  expect(await pair.background.embedQuery('b')).toBeNull();
  expect(pair.foreground.startup_detail).toEqual(detail);
  expect(pair.foreground).not.toHaveProperty('startRefusal');
  expect(pair.foreground.localUnavailable?.reason).toBe('broker_unavailable');
  expect(localNotices).toEqual(['unavailable']);
  expect(globalNotices).toBe(0);
  expect(getEmbeddingAvailability().available).toBe(true);
});
test('3872: another project still serves, and retry in the original pair clears only its local warning on a vector', async () => {
  let attempts = 0;
  const localNotices: string[] = [], otherNotices: string[] = [];
  const target = targetPair();
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    onLocalNotice: kind => { localNotices.push(kind); },
    compose() { return ++attempts === 1 ? { kind: 'retry', detail } : { kind: 'ready', providers: target.pair }; } });
  const other = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    onLocalNotice: kind => { otherNotices.push(kind); }, compose: () => ({ kind: 'ready', providers: target.pair }) });
  expect(await pair.foreground.embedQuery('a')).toBeNull();
  expect(await other.foreground.embedQuery('b')).not.toBeNull();
  expect(localNotices).toEqual(['unavailable']); expect(otherNotices).toEqual([]);
  expect((await pair.foreground.embedDocumentAttributed('c'))).toBe(target.scalar);
  expect(localNotices).toEqual(['unavailable', 'restored']); expect(attempts).toBe(2);
  expect(pair.background.startup_detail).toBeUndefined();
  expect(pair.background.localUnavailable).toBeUndefined();
  expect(getEmbeddingAvailability().available).toBe(true);
});
test('3872: later incompatible slot is a local conflict, with no realm episode or false restored notice', async () => {
  let attempts = 0;
  const localNotices: string[] = [];
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    onLocalNotice: kind => { localNotices.push(kind); },
    compose() { return ++attempts === 1 ? { kind: 'retry', detail } : { kind: 'conflict' }; } });
  expect(await pair.foreground.embedQuery('a')).toBeNull();
  expect(await pair.foreground.embedQuery('b')).toBeNull();
  expect(await pair.background.embedQuery('c')).toBeNull();
  expect(attempts).toBe(2); expect(pair.foreground.startup_detail).toBeUndefined();
  expect(pair.background.localUnavailable).toEqual({ reason: 'broker_composition_refused', detail: 'realm_composition_conflict' });
  expect(localNotices).toEqual(['unavailable']);
  expect(getEmbeddingAvailability().available).toBe(true);
});
test('unexpected retry-closure throw is all-null/generic and does not become a negative latch', async () => {
  let attempts = 0; const target = targetPair();
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    compose() { if (++attempts === 1) throw new Error('not persisted'); return { kind: 'ready', providers: target.pair }; } });
  expect(await pair.foreground.embedQuery('x')).toBeNull();
  expect(pair.foreground.startup_detail).toBeUndefined();
  expect(await pair.foreground.embedQuery('x')).not.toBeNull(); expect(attempts).toBe(2);
});
