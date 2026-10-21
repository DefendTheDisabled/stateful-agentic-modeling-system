/** CP-stm-093 B: pure deferred-pair controls, not actual Linux R/slot/process proof. */
import { expect, test } from 'bun:test';
import { AvailabilitySeam, BrokerRealmMirror, type RealmAvailabilityHooks } from '../../src/embedding/broker/availability.js';
import { linuxStartupDetail } from '../../src/embedding/broker/custody-backend.js';
import { createRetryableBrokerProviders, type BrokerProviderFacade, type BrokerProviderPair } from '../../src/embedding/broker/provider.js';

const detail = linuxStartupDetail('linux_runtime_directory_unavailable', true);
function targetPair(calls: string[] = []) {
  const vector = new Float32Array([1]);
  const scalar = { vector, binding: 'cpu/q8' as const };
  const batch = { vectors: [vector], bindings: ['cpu/q8' as const] };
  const facade = (serviceClass: 'foreground' | 'background'): BrokerProviderFacade => ({
    serviceClass, modelId: 'test-model', dimensions: 1,
    servedBinding: () => 'webgpu/fp16', // deliberately different: attribution may not be reconstructed from this
    async embedQuery() { calls.push(serviceClass); return vector; },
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
test('failed qualification rechecks in the same pair; the ORIGINAL keyed episode clears only on an actual vector after borrow', async () => {
  let held: { token: number; generation: number } | null = null, entered = 0, clears = 0;
  const hooks: RealmAvailabilityHooks = {
    enterUnavailable(_reason, token, generation) {
      if (held) return { transition: 'unchanged', episodeEpoch: entered, toastClaimed: false };
      entered++; held = { token, generation };
      return { transition: 'entered', episodeEpoch: entered, toastClaimed: true };
    },
    clearUnavailable(token, generation) {
      if (!held || held.token !== token || held.generation !== generation) return false;
      held = null; clears++; return true;
    },
  };
  let attempts = 0;
  const target = targetPair(), otherSeam = new AvailabilitySeam(), otherMirror = new BrokerRealmMirror(otherSeam, hooks);
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail, realm: hooks,
    compose() { attempts++; return attempts <= 2 ? { kind: 'retry', detail } : { kind: 'ready', providers: target.pair }; } });
  expect(await pair.foreground.embedQuery('a')).toBeNull();
  expect(await pair.background.embedQuery('b')).toBeNull();
  expect(attempts).toBe(2); expect(entered).toBe(1); expect(clears).toBe(0);
  expect(pair.foreground.startup_detail).toEqual(detail);
  expect(pair.foreground).not.toHaveProperty('startRefusal');
  otherSeam.emit('unreachable'); // another mirror cannot clear the first one's key
  otherMirror.recordSuccess(); expect(clears).toBe(0);
  expect((await pair.foreground.embedDocumentAttributed('c')).vector).not.toBeNull();
  expect(attempts).toBe(3); expect(entered).toBe(1); expect(clears).toBe(1); expect(held).toBeNull();
  expect(pair.background.startup_detail).toBeUndefined();
});
test('unexpected retry-closure throw is all-null/generic and does not become a negative latch', async () => {
  let attempts = 0; const target = targetPair();
  const pair = createRetryableBrokerProviders({ modelId: 'test-model', dimensions: 1, initialDetail: detail,
    compose() { if (++attempts === 1) throw new Error('not persisted'); return { kind: 'ready', providers: target.pair }; } });
  expect(await pair.foreground.embedQuery('x')).toBeNull();
  expect(pair.foreground.startup_detail).toBeUndefined();
  expect(await pair.foreground.embedQuery('x')).not.toBeNull(); expect(attempts).toBe(2);
});
