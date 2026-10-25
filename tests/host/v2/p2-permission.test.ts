import { expect, spyOn, test } from 'bun:test';
import type { PermissionInput } from '@sams/opencode-v2';
import { deferred } from './p1-fixtures.js';
import { world, call, text } from './p2-fixtures.js';
import * as sqlTools from '../../../src/read/tools.js';

const query = 'UPDATE sessions SET summary = ? WHERE id = ?';
const args = (session = 'ses_a') => ({ mode: 'maintenance', query, params: ['recovered', session],
  write_tables: ['sessions'], reason: 'Recovery fixture', max_rows: 1, affected_entry_ids: ['p2-fixture:1'] });
const slots = ['reason', 'operation', 'target_table', 'expected_rows', 'query', 'params', 'write_tables', 'affected_entry_ids'];

test('P2-T7 default: no rule or forced prompt; host default permits', async () => {
  const { host } = await world();
  // The fake host's default assert is allow, with no prompt or rule injected by SAMS.
  const result = JSON.parse(text(await host.invoke('sams_sql', args(), call())));
  expect(result.row_count).toBe(1);
  expect(host.prompts).toBe(0);
  expect(host.assertions).toHaveLength(1);
  expect(Object.keys(host.assertions[0]!)).toEqual(['sessionID', 'agent', 'action', 'resources', 'save', 'metadata', 'source']);
  expect(host.assertions[0]).not.toHaveProperty('effect');
  expect(host.assertions[0]).not.toHaveProperty('rule');
});

test('P2-T7 ask: exact ordered metadata; no governed SQL before permit', async () => {
  const { host } = await world();
  const gate = deferred();
  let request!: PermissionInput;
  host.permission.assert = async input => { request = input; await gate.promise; };
  const original = sqlTools.executeMaintenanceSQL;
  let sqlCalls = 0;
  const spy = spyOn(sqlTools, 'executeMaintenanceSQL').mockImplementation((...args) => { sqlCalls++; return original(...args); });
  try {
    const pending = host.invoke('sams_sql', args(), call());
    expect(request.action).toBe('sams_sql:maintenance');
    expect(Object.keys(request.metadata!)).toEqual(slots);
    expect(request.metadata).toEqual({ reason: 'Recovery fixture', operation: 'UPDATE', target_table: 'sessions', expected_rows: '1',
      query, params: '["recovered","ses_a"]', write_tables: '["sessions"]', affected_entry_ids: '["p2-fixture:1"]' });
    expect(request.source).toEqual({ type: 'tool', messageID: 'msg_ses_a', id: 'call_ses_a' });
    expect(sqlCalls).toBe(0);
    gate.resolve();
    expect(JSON.parse(text(await pending)).row_count).toBe(1);
    expect(sqlCalls).toBe(1);
  } finally { spy.mockRestore(); }
});

test('P2-T7 deny/feedback/timeout: rejection stays a tool failure and runs no governed SQL', async () => {
  const { host } = await world();
  const original = sqlTools.executeMaintenanceSQL;
  let sqlCalls = 0;
  const spy = spyOn(sqlTools, 'executeMaintenanceSQL').mockImplementation((...args) => { sqlCalls++; return original(...args); });
  try {
    for (const reason of ['deny', 'feedback: correct the query', 'timeout', 'plain rejection']) {
      const rejection = new Error(reason);
      host.permission.assert = async () => { throw rejection; };
      await expect(host.invoke('sams_sql', args(), call())).rejects.toBe(rejection);
      expect(sqlCalls).toBe(0);
    }
    const gate = deferred();
    host.permission.assert = async () => { await gate.promise; };
    const controller = new AbortController();
    const late = host.invoke('sams_sql', args(), call('ses_a', 'state-manager', controller));
    controller.abort(new Error('cancel pending ask'));
    gate.resolve();
    await expect(late).rejects.toThrow('cancel pending ask');
    expect(sqlCalls).toBe(0);
  } finally { spy.mockRestore(); }
});

test('P2-T7: a saved A resource cannot grant B', async () => {
  const { host } = await world();
  const saved = new Set<string>();
  const prompts: string[] = [];
  host.permission.assert = async input => {
    if (input.resources.every(resource => saved.has(resource))) return;
    prompts.push(input.sessionID);
    if (input.sessionID === 'ses_b') throw new Error('B still needs approval');
    input.save?.forEach(resource => saved.add(resource));
  };
  expect(JSON.parse(text(await host.invoke('sams_sql', args(), call()))).row_count).toBe(1);
  await host.invoke('sams_sql', args(), call());
  expect(prompts).toEqual(['ses_a']);
  await expect(host.invoke('sams_sql', args('ses_b'), call('ses_b'))).rejects.toThrow('B still needs approval');
  expect(prompts).toEqual(['ses_a', 'ses_b']);
  expect([...saved]).toEqual(['sams_sql:maintenance:ses_a']);
});
