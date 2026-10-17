import { describe, expect, test } from 'bun:test';
import { acquireConfiguredRoster } from '../../src/plugin/configured-roster.js';

const success = (data: unknown[]) => ({ data, response: new Response(null, { status: 200 }) });

describe('CP085 B5 — bounded configured roster, not callability evidence', () => {
  test('actual response envelope, native filtering, hidden custom member and every alias/model/inheritance descriptor', async () => {
    let signal: AbortSignal | undefined; let receiver: unknown;
    const app = { agents(options: { signal: AbortSignal }) { signal = options.signal; receiver = this;
      return Promise.resolve(success([
        { name: 'native', native: true }, { name: 'custom-hidden', native: false, hidden: true,
          model_profiles: [{ alias: 'fast', model: { providerID: 'p', modelID: 'm1' } },
            { alias: 'deep', model: 'p/m2', variant: 'high' }] },
        { name: 'scalar', model: 'p/only' }, { name: 'object', model: { providerID: 'p', modelID: 'one' } },
        { name: 'inherited' },
      ]));
    } };
    expect(await acquireConfiguredRoster({ app })).toEqual({ status: 'known', agents: [
      { name: 'custom-hidden', models: ['fast: p/m1', 'deep: p/m2 (variant high)'] },
      { name: 'scalar', models: ['p/only'] }, { name: 'object', models: ['p/one'] },
      { name: 'inherited', models: ["inherits the session's model"] },
    ] });
    expect(receiver).toBe(app); expect(signal).toBeInstanceOf(AbortSignal); expect(signal!.aborted).toBe(false);
  });

  test('a successful empty configured list is known, while absent/malformed/error responses are unknown', async () => {
    expect(await acquireConfiguredRoster({ app: { agents: () => success([]) } })).toEqual({ status: 'known', agents: [] });
    expect(await acquireConfiguredRoster({})).toMatchObject({ status: 'unknown', reason: 'missing_method' });
    for (const response of [null, { data: [] }, { data: {}, response: new Response(null) },
      { data: [], error: 'failed', response: new Response(null) },
      { data: [], response: new Response(null, { status: 404 }) },
      success(['not an agent']), success([{ name: '' }]), success([{ name: 'x', native: 'true' }]),
      success([{ name: 'x', model: {} }]), success([{ name: 'x', model_profiles: {} }]),
      success([{ name: 'x', model_profiles: [{ alias: 'a', model: 'p/m', variant: {} }] }]),
    ]) expect((await acquireConfiguredRoster({ app: { agents: () => response } })).status).toBe('unknown');
  });

  test('synchronous throw and rejection fail nonfatally rather than inventing an empty roster', async () => {
    for (const agents of [() => { throw new Error('sync'); }, () => Promise.reject(new Error('async'))]) {
      expect(await acquireConfiguredRoster({ app: { agents } })).toMatchObject({ status: 'unknown', reason: 'request_failed' });
    }
  });

  test('request/body-parsing promise shares the deadline and late success cannot replace the frozen unknown result', async () => {
    let signal: AbortSignal | undefined; let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const result = await acquireConfiguredRoster({ app: { agents(options: { signal: AbortSignal }) {
      signal = options.signal; return pending;
    } } }, 10);
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' }); expect(signal!.aborted).toBe(true);
    finish(success([{ name: 'late' }])); await Promise.resolve(); await Promise.resolve();
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
  });

  test('late failure after timeout is handled and cannot mutate the returned roster', async () => {
    let fail!: (error: Error) => void;
    const pending = new Promise((_resolve, reject) => { fail = reject; });
    const result = await acquireConfiguredRoster({ app: { agents: () => pending } }, 10);
    fail(new Error('late parse failure')); await Promise.resolve(); await Promise.resolve();
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
  });
});
