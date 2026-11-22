import { describe, expect, test } from 'bun:test';
import { acquireConfiguredRoster } from '../../src/host/v2/roster.js';

const success = (data: unknown[]) => ({ data });

describe('CP085 B5 — bounded configured roster, not callability evidence', () => {
  test('actual response envelope, native filtering, hidden custom member and every alias/model/inheritance descriptor', async () => {
    let receiver: unknown;
    const agent = { list() { receiver = this;
      return Promise.resolve(success([
        { id: 'build' }, { id: 'custom-hidden', hidden: true,
          modelProfiles: [{ alias: 'fast', model: { providerID: 'p', id: 'm1' } },
            { alias: 'deep', model: { providerID: 'p', id: 'm2', variant: 'high' } }] },
        { id: 'explicit', model: { providerID: 'p', id: 'one' } }, { id: 'inherited' },
      ]));
    } };
    expect(await acquireConfiguredRoster({ agent })).toEqual({ status: 'known', agents: [
      { name: 'custom-hidden', models: ['fast: p/m1', 'deep: p/m2 (variant high)'],
        keys: [{ alias: 'fast', model: 'p/m1' }, { alias: 'deep', model: 'p/m2', variant: 'high' }] },
      { name: 'explicit', models: ['p/one'], keys: [{ model: 'p/one' }] },
      { name: 'inherited', models: ["inherits the session's model"], keys: [] },
    ] });
    expect(receiver).toBe(agent);
  });

  test('a successful empty configured list is known, while absent/malformed/error responses are unknown', async () => {
    expect(await acquireConfiguredRoster({ agent: { list: async () => success([]) } })).toEqual({ status: 'known', agents: [] });
    expect(await acquireConfiguredRoster({})).toMatchObject({ status: 'unknown', reason: 'missing_method' });
    for (const response of [null, [], { data: {} }, success(['not an agent']), success([{ id: '' }]),
      success([{ id: 'x' }, { id: 'x' }]), success([{ id: 'x', hidden: 'true' }]),
      success([{ id: 'x', model: {} }]), success([{ id: 'x', modelProfiles: {} }]),
      success([{ id: 'x', modelProfiles: [{ alias: 'a', model: { providerID: 'p', id: 'm', variant: {} } }] }]),
    ]) expect((await acquireConfiguredRoster({ agent: { list: async () => response } })).status).toBe('unknown');
  });

  test('synchronous throw and rejection fail nonfatally rather than inventing an empty roster', async () => {
    for (const list of [() => { throw new Error('sync'); }, () => Promise.reject(new Error('async'))]) {
      expect(await acquireConfiguredRoster({ agent: { list } })).toMatchObject({ status: 'unknown', reason: 'request_failed' });
    }
  });

  test('the native roster wait is bounded and late success cannot replace the frozen unknown result', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const result = await acquireConfiguredRoster({ agent: { list: () => pending } }, 10);
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
    finish(success([{ id: 'late' }])); await Promise.resolve(); await Promise.resolve();
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
  });

  test('late failure after timeout is handled and cannot mutate the returned roster', async () => {
    let fail!: (error: Error) => void;
    const pending = new Promise((_resolve, reject) => { fail = reject; });
    const result = await acquireConfiguredRoster({ agent: { list: () => pending } }, 10);
    fail(new Error('late parse failure')); await Promise.resolve(); await Promise.resolve();
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
  });
});
