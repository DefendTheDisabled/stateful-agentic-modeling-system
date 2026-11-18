import { describe, expect, test } from 'bun:test';
import { acquireConfiguredRoster, HOST_BUILTIN_IDS, readRosterAgents } from '../../../src/host/v2/roster.js';

const ref = (id: string, variant?: string) => ({ providerID: 'provider', id, ...(variant ? { variant } : {}) });
const context = (data: unknown) => ({ agent: { list: async () => ({ location: { directory: '/p4' }, data }) } });

describe('CP107 P4-T6 configured roster', () => {
  test('unwraps only .data; preserves profiles, scalar variant and inheritance with stable IDs', async () => {
    const host = context([
      { id: 'profiled', name: 'Not the stable ID', model: ref('ignored-scalar'), modelProfiles: [
        { alias: 'fast', model: ref('small') }, { alias: 'deep', model: ref('large', 'max') },
      ] },
      { id: 'scalar', name: 'Pretty scalar', model: ref('scalar-model', 'high') },
      { id: 'inherited', name: 'Inherited' },
    ]);
    expect(await acquireConfiguredRoster(host)).toEqual({ status: 'known', agents: [
      // CP-stm-126 C4: structured model keys beside the display strings.
      { name: 'profiled', models: ['fast: provider/small', 'deep: provider/large (variant max)'],
        keys: [{ model: 'provider/small', alias: 'fast' }, { model: 'provider/large', alias: 'deep', variant: 'max' }] },
      { name: 'scalar', models: ['provider/scalar-model (variant high)'], keys: [{ model: 'provider/scalar-model', variant: 'high' }] },
      { name: 'inherited', models: ["inherits the session's model"], keys: [] },
    ] });
    expect(await acquireConfiguredRoster({ agent: { list: async () => [ { id: 'bare-array-is-not-native' } ] } }))
      .toEqual({ status: 'unknown', reason: 'invalid_response' });
  });

  test('excludes precisely six native IDs, including customized built-ins, but keeps hidden configured agents', async () => {
    expect(HOST_BUILTIN_IDS).toEqual(['build', 'general', 'explore', 'compaction', 'title', 'summary']);
    const builtin = HOST_BUILTIN_IDS.map(id => ({ id, name: `Customized ${id}`, model: ref('custom') }));
    const data = [...builtin, { id: 'hidden-configured', hidden: true }, { id: 'custom', name: 'Build' }];
    // Disabled agents have already been removed by Core's post-config transform. No editor/config scan occurs.
    const roster = await acquireConfiguredRoster(context(data));
    expect(roster).toEqual({ status: 'known', agents: [
      { name: 'hidden-configured', models: ["inherits the session's model"], keys: [] },
      { name: 'custom', models: ["inherits the session's model"], keys: [] },
    ] });
  });

  test('uses the authoritative service-list order, not editor insertion order or display-name sorting', async () => {
    const host = { agent: {
      list: async () => ({ data: [{ id: 'chosen-default' }, { id: 'build' }, { id: 'first-in-editor' }] }),
      transform: () => { throw new Error('editor is not a default-order reader'); },
    } };
    const native = await readRosterAgents(host);
    expect(native.status === 'known' && native.agents[0]!.id).toBe('chosen-default');
    const roster = await acquireConfiguredRoster(host);
    expect(roster.status === 'known' && roster.agents.map(agent => agent.name)).toEqual(['chosen-default', 'first-in-editor']);
  });

  test('empty native list is known empty; missing, failed and malformed readers have reasons', async () => {
    expect(await acquireConfiguredRoster(context([]))).toEqual({ status: 'known', agents: [] });
    expect(await acquireConfiguredRoster({})).toEqual({ status: 'unknown', reason: 'missing_method' });
    expect(await acquireConfiguredRoster({ agent: { list: async () => { throw new Error('failed'); } } }))
      .toEqual({ status: 'unknown', reason: 'request_failed' });
    for (const [data, reason] of [
      [[{ name: 'display-only' }], 'invalid_agent_id'],
      [[{ id: 'same' }, { id: 'same' }], 'invalid_agent_id'],
      [[{ id: 'agent', model: 'v1/string-model' }], 'invalid_model'],
      [[{ id: 'agent', modelProfiles: {} }], 'invalid_profiles'],
      [[{ id: 'agent', modelProfiles: [{ alias: 'deep', model: { providerID: 'p', modelID: 'old-v1-key' } }] }], 'invalid_profile'],
    ] as const) expect(await acquireConfiguredRoster(context(data))).toEqual({ status: 'unknown', reason });
  });

  test('bounds an uncooperative reader and consumes its late rejection without changing the result', async () => {
    let reject!: (error: Error) => void;
    const waiting = new Promise<unknown>((_, fail) => { reject = fail; });
    const result = await acquireConfiguredRoster({ agent: { list: () => waiting } }, 5);
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
    reject(new Error('late failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(result).toEqual({ status: 'unknown', reason: 'timeout' });
  });

  test('aborts a pending acquisition; an already aborted reader is never called', async () => {
    const abort = new AbortController();
    let calls = 0;
    const host = { agent: { list: () => { calls++; return new Promise<unknown>(() => {}); } } };
    const request = acquireConfiguredRoster(host, 2000, abort.signal);
    abort.abort();
    expect(await request).toEqual({ status: 'unknown', reason: 'aborted' });
    const before = calls;
    expect(await acquireConfiguredRoster(host, 2000, abort.signal)).toEqual({ status: 'unknown', reason: 'aborted' });
    expect(calls).toBe(before);
    expect(await acquireConfiguredRoster(host, NaN)).toEqual({ status: 'unknown', reason: 'invalid_timeout' });
  });
});
