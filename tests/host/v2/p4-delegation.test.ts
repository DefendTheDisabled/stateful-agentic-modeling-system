import { describe, expect, test } from 'bun:test';
import type { SessionEvent } from '@sams/opencode-v2';
import { registerDelegation, type DelegationAfter, type DelegationObservation } from '../../../src/host/v2/delegation.js';
import { world } from './p2-fixtures.js';

const model = (id = 'small', variant?: string) => ({ providerID: 'provider', id, ...(variant ? { variant } : {}) });
const known = <T>(value: T) => ({ status: 'known' as const, value });
function call(id = 'call_1', input: Record<string, unknown> = {}, status: 'running' | 'completed' = 'completed', receipt?: string): Extract<DelegationAfter, { status: 'completed' }> {
  return { tool: 'subagent', sessionID: 'ses_parent', agent: 'principal-gpt', messageID: 'msg_parent', id,
    input: { agent: 'associate-gpt', description: 'test task', prompt: 'not recorded', ...input }, status: 'completed',
    result: { output: { sessionID: 'ses_child', status, output: 'not recorded' },
      metadata: { sessionID: 'ses_child', status, ...(receipt ? { receipt } : {}) },
      content: `<subagent sessionID="ses_child" state="${status}">not recorded</subagent>` } };
}
function created(parentID?: string, directory = '/p2-fixture'): Extract<SessionEvent, { type: 'session.created' }> {
  return { id: 'event_created', type: 'session.created', created: 1,
    location: { directory }, durable: { aggregateID: 'ses_child', seq: 1, version: 1 },
    data: { sessionID: 'ses_child', projectID: 'fixture-project', location: { directory }, slug: 'child', version: '1',
      agent: 'associate-gpt', model: model(), ...(parentID === undefined ? {} : { parentID }) } };
}
async function fixture() {
  const base = await world();
  const callbacks: Array<(event: DelegationAfter) => Promise<void>> = [], observations: DelegationObservation[] = [];
  let disposals = 0;
  base.host.sessions.set('ses_parent', { id: 'ses_parent', agent: 'principal-gpt', model: model() });
  base.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'associate-gpt', model: model() });
  base.host.agent.list = async () => ({ location: { directory: '/p2-fixture' }, data: [
    { id: 'associate-gpt', model: model(), modelProfiles: [
      { alias: 'fast', model: model() }, { alias: 'deep', model: model('large', 'max') },
    ] },
    { id: 'assistant', model: model('other') },
  ] });
  const context = { ...base.host, tool: { ...base.host.tool,
    async hook(name: 'execute.after', callback: (event: DelegationAfter) => Promise<void>) {
      expect(name).toBe('execute.after'); callbacks.push(callback);
      return { dispose: async () => { disposals++; const index = callbacks.indexOf(callback); if (index >= 0) callbacks.splice(index, 1); } };
    },
  } };
  const state = { ...base.deps, resolvedConfig: { ...base.deps.resolvedConfig } };
  const delegation = await registerDelegation(context, base.activation, state, item => observations.push(item));
  return { ...base, context, state, delegation, callbacks, observations, disposals: () => disposals,
    emit: async (event: DelegationAfter) => { for (const callback of callbacks) await callback(event); },
    rows: () => base.db.query('SELECT * FROM delegation_events ORDER BY id').all() as Record<string, unknown>[],
  };
}

describe('CP107 P4-T7 native delegation observation', () => {
  test('registers the real hook and records a completed child, actual model/profile and idempotent terminal sink', async () => {
    const w = await fixture();
    expect(w.callbacks).toHaveLength(1);
    await w.emit(call());
    expect(w.observations[0]).toMatchObject({ child: known('ses_child'), target: known('associate-gpt'),
      model: known(model()), profile: { status: 'unknown', reason: 'profile_unavailable' }, state: 'completed', caller: 'principal-gpt', callID: 'call_1' });
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')).toMatchObject({ parentSessionId: 'ses_parent', agentName: 'associate-gpt' });
    expect(w.db.query('SELECT parent_session_id FROM sessions WHERE id = ?').get('ses_child')).toEqual({ parent_session_id: 'ses_parent' });
    expect(w.rows()).toMatchObject([{ outcome_status: 'completed', session_id: 'ses_parent', callee_agent_id: 'associate-gpt' }]);
    await w.emit(call());
    expect(w.rows()).toHaveLength(1);
    expect(JSON.stringify(w.observations)).not.toContain('not recorded');
  });

  test('async, released and both joined receipts stay running, never terminal partial/completed rows', async () => {
    const w = await fixture();
    for (const [index, receipt] of ['started', 'released', 'joined-async', 'joined-sync'].entries()) {
      await w.emit(call(`call_${index}`, { async: true, ...(receipt.startsWith('joined') ? { sessionID: 'ses_child' } : {}) }, 'running', receipt));
    }
    expect(w.observations.map(item => item.state)).toEqual(['running', 'running', 'running', 'running']);
    expect(w.observations.map(item => item.receipt)).toEqual(['started', 'released', 'joined-async', 'joined-sync']);
    expect(w.rows()).toEqual([]);
    expect(w.deps.sessionManager.isSubagentSession('ses_child', w.db)).toBe(true);
    await w.emit(call('contradictory-join', { sessionID: 'ses_child' }, 'completed', 'joined-sync'));
    expect(w.observations.at(-1)!.state).toBe('running');
    expect(w.rows()).toEqual([]);
  });

  test('continuations apply target/model switches without clobbering grandchildren or parent identity', async () => {
    const w = await fixture();
    await w.emit(call('first', { model_profile: 'fast' }));
    w.deps.sessionManager.addToSessionTree('ses_child', 'ses_grandchild', 'assistant', 'provider/other', w.db);
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'associate-gpt', model: model('large', 'max') });
    await w.emit(call('profile-switch', { sessionID: 'ses_child', model_profile: 'deep' }));
    expect(w.observations.at(-1)).toMatchObject({ profile: known('deep'), model: known(model('large', 'max')), continuation: true });
    await w.emit(call('warm-continue', { sessionID: 'ses_child' }));
    expect(w.observations.at(-1)!.profile).toEqual({ status: 'unknown', reason: 'profile_unavailable' });
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'assistant', model: model('other') });
    await w.emit(call('target-switch', { sessionID: 'ses_child', agent: 'assistant', model: 'provider/other' }));
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')).toMatchObject({ agentName: 'assistant', model: 'provider/other', children: ['ses_grandchild'] });
    expect(w.deps.sessionManager.getSession('ses_parent')?.agent_name).toBe('principal-gpt');
    expect(w.deps.sessionManager.getSessionTree().get('ses_parent')?.agentName).toBe('principal-gpt');
    w.delegation.created(created('ses_parent')); // delayed creation is older evidence than the native switch
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')).toMatchObject({ agentName: 'assistant', model: 'provider/other', children: ['ses_grandchild'] });
    expect(w.observations.at(-1)!.profile).toEqual({ status: 'unknown', reason: 'profile_unavailable' });
    expect(w.rows().at(-1)!.used_persistent_session).toBe(1);
  });

  test('cold resume recovers ancestry/actual model but never invents an unexposed current alias', async () => {
    const w = await fixture();
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'associate-gpt', model: model('large', 'max') });
    await w.emit(call('cold', { sessionID: 'ses_child' }));
    expect(w.observations[0]).toMatchObject({ child: known('ses_child'), model: known(model('large', 'max')),
      profile: { status: 'unknown', reason: 'profile_unavailable' } });
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')!.parentSessionId).toBe('ses_parent');
  });

  test('session.created uses native parentID, is ordering-safe and does not manufacture a completed call', async () => {
    const w = await fixture();
    w.delegation.created(created('ses_parent'));
    expect(w.deps.sessionManager.isSubagentSession('ses_child', w.db)).toBe(true);
    expect(w.rows()).toEqual([]);
    await w.emit(call('first', { model_profile: 'fast' }));
    w.delegation.created(created('ses_parent'));
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')!.agentName).toBe('associate-gpt');
    const fresh = await fixture();
    fresh.delegation.created(created(undefined)); // a fork/root has no delegation parentID
    expect(fresh.deps.sessionManager.isSubagentSession('ses_child', fresh.db)).toBe(false);
    fresh.delegation.created(created('ses_parent', '/foreign'));
    expect(fresh.deps.sessionManager.isSubagentSession('ses_child', fresh.db)).toBe(false);
  });

  test('native failed-child header is aborted; a refused launch is rejected; neither claims completion', async () => {
    const w = await fixture();
    const error = (message: string, id: string, input: unknown): DelegationAfter => ({ tool: 'subagent', sessionID: 'ses_parent', agent: 'principal-gpt',
      messageID: 'msg_parent', id, input, status: 'error', error: { message } });
    await w.emit(error('Subagent failed (sessionID: ses_child).\nCause: failed', 'failed', { agent: 'associate-gpt' }));
    await w.emit(error('Unknown agent: missing', 'refused', { agent: 'missing' }));
    await w.emit(error('Subagent session not found: ses_missing', 'missing', { agent: 'associate-gpt', sessionID: 'ses_missing' }));
    expect(w.observations.map(item => item.state)).toEqual(['error', 'error', 'error']);
    expect(w.observations[1]!.child).toEqual({ status: 'unknown', reason: 'no_child_receipt' });
    expect(w.rows().map(row => row.outcome_status)).toEqual(['aborted', 'rejected', 'rejected']);
    expect(w.observations[0]!.profile).toEqual({ status: 'unknown', reason: 'failed_call_profile_unconfirmed' });
  });

  test('ignores v1 task metadata and rejects malformed/contradictory encoded outputs, without fake completion', async () => {
    const w = await fixture();
    await w.emit({ ...call(), tool: 'task' });
    expect(w.observations).toEqual([]);
    await w.emit({ ...call('v1'), result: { metadata: { sessionId: 'ses_child', model: 'provider/fake' } } });
    await w.emit({ ...call('conflict'), result: { output: { sessionID: 'ses_child', status: 'completed', output: 'text' },
      metadata: { sessionID: 'different', status: 'completed' } } });
    expect(w.observations.map(item => item.state)).toEqual(['unknown', 'unknown']);
    expect(w.observations.every(item => item.reason === 'invalid_encoded_receipt')).toBe(true);
    expect(w.rows()).toEqual([]);
  });

  test('unavailable child stays unknown and delegation never reads the unused profile roster', async () => {
    const w = await fixture();
    w.host.sessions.delete('ses_child');
    await w.emit(call('child-missing', { model: 'provider/not-actual' }));
    expect(w.observations[0]!.child).toEqual(known('ses_child')); // native receipt proves only ID and status
    expect(w.observations[0]!.model.status).toBe('unknown');
    expect(JSON.stringify(w.observations[0]!.model)).toContain('child_read_failed:');
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'associate-gpt', model: model() });
    let rosterCalls = 0;
    w.context.agent.list = async () => { rosterCalls++; throw new Error('roster unavailable'); };
    await w.emit(call('roster-missing'));
    expect(w.observations.at(-1)!.profile).toEqual({ status: 'unknown', reason: 'profile_unavailable' });
    expect(rosterCalls).toBe(0);
  });

  test('a native model does not imply an unobserved alias or a scalar profile', async () => {
    const w = await fixture();
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'associate-gpt', model: model('small', 'default') });
    await w.emit(call('default-variant'));
    expect(w.observations[0]!.profile).toEqual({ status: 'unknown', reason: 'profile_unavailable' });
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent', agent: 'assistant', model: model('other') });
    await w.emit(call('scalar', { agent: 'assistant' }));
    expect(w.observations.at(-1)!.profile).toEqual({ status: 'unknown', reason: 'profile_unavailable' });
  });

  test('foreign parent/child and contradictory ownership cannot write a terminal row', async () => {
    const w = await fixture();
    w.host.sessions.set('ses_parent', { id: 'ses_parent', location: { directory: '/foreign' } });
    await w.emit(call('foreign-parent'));
    expect(w.observations).toEqual([]);
    w.host.sessions.set('ses_parent', { id: 'ses_parent' });
    w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'someone-else', agent: 'associate-gpt' });
    await w.emit(call('foreign-child'));
    expect(w.observations.at(-1)!.child).toEqual({ status: 'unknown', reason: 'child_ownership_mismatch' });
    expect(w.rows()).toEqual([]);
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')).toBeUndefined();
  });

  test('cleanup withdraws its registration and retained callbacks cannot mutate afterward', async () => {
    const w = await fixture();
    const callback = w.callbacks[0]!;
    await w.activation.cleanup();
    expect(w.callbacks).toEqual([]);
    expect(w.disposals()).toBe(1);
    await expect(callback(call('late'))).resolves.toBeUndefined();
    expect(w.observations).toEqual([]);
  });

  test('cleanup during an awaited child read blocks late writes and contains the hook result', async () => {
    const w = await fixture();
    const get = w.context.session.get;
    let began!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    w.context.session.get = async input => {
      if (input.sessionID === 'ses_child') { began(); await held; }
      return get(input);
    };
    const pending = w.emit(call());
    await started;
    const stopped = w.activation.cleanup();
    release();
    await expect(pending).resolves.toBeUndefined();
    await stopped;
    expect(w.deps.sessionManager.getSessionTree().get('ses_child')).toBeUndefined();
    expect(w.observations).toEqual([]);
  });

  test('disabled SAMS hooks do not create sessions or observe calls', async () => {
    const w = await fixture();
    w.state.resolvedConfig.hook_enabled = false;
    w.delegation.created(created('ses_parent'));
    await w.emit(call());
    expect(w.observations).toEqual([]);
    expect(w.deps.sessionManager.getSessionTree().size).toBe(0);
    expect(w.rows()).toEqual([]);
  });
});
