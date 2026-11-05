/** CP-stm-107 N2: new carried behavior at native seams. */
import { expect, test } from 'bun:test';
import { startWorld, text } from './p3-start-fixtures.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import { world, call } from './p2-fixtures.js';
import { createHookHistory, materializeHistory } from '../../../src/host/v2/history.js';

test('N2 C1: a second change before pending notice delivery does not repeat the first change', async () => {
  const f = await startWorld('refuse');
  try {
    f.db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash,created_at,modified_at)
      VALUES ('test-project:2','constraint','Second rule','Original second rule.','agent','ALWAYS_LOADED',?,'2026-01-01','2026-01-01')`)
      .run(computeContentHash('Original second rule.'));
    await f.admit(); await f.prepare();
    f.edit('First rule changed.');
    await f.prepare();
    const first = f.host.waiting.get('ses_root')![0];
    expect(first.payload.text).toContain('test-project:1');
    f.db.query('UPDATE state_entries SET content=?,content_hash=?,version=version+1 WHERE entry_id=?')
      .run('Second rule changed.', computeContentHash('Second rule changed.'), 'test-project:2');
    const delivered = await f.prepare(); // Promote the earlier notice before forming the next one.
    expect(text(delivered.messages)).toContain('<sams:activation');
    const second = f.host.waiting.get('ses_root')![0];
    expect(second.payload.text).toContain('test-project:2');
    expect(second.payload.text).not.toContain('test-project:1');
    await f.prepare();
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    expect(f.logs().some(row => row.notice_key === (first.payload.metadata!.stored_notice as { key: string }).key && row.carrier_saved === 1)).toBe(true);
    expect(f.host.wakes).toBe(0);
  } finally { await f.close(); }
});

test('N2 file-search records native ancestry, call identity and truthful unknown output limits', async () => {
  const w = await world();
  w.deps.observationHost = {
    ancestry: id => ({ root: 'ses_native_root', evidence: { method: 'host_capability', status: 'root', hops: 1,
      chain: [id!, 'ses_native_root'] } }),
    outputLimits: () => ({ status: 'unknown', reason: 'N2_fixture_limit' }),
  };
  await w.host.invoke('file_search', { query: 'unmatched N2 fixture' }, call('ses_native_child', 'ordinary-agent'));
  const row = w.db.query<any, []>('SELECT root_session_id,root_evidence_json,host_call_id,payload_json FROM file_search_observations').get();
  expect(row.root_session_id).toBe('ses_native_root');
  expect(JSON.parse(row.root_evidence_json)).toMatchObject({ method: 'host_capability', status: 'root', hops: 1 });
  expect(row.host_call_id).toBe('call_ses_native_child');
  expect(JSON.parse(row.payload_json).produced).toMatchObject({ native_truncation: null,
    output_limits: { status: 'unknown', reason: 'N2_fixture_limit' } });
});

test('N2 C5: production S9 reads identity/stimulus facts, not unused assistant tool payloads; full oracle stays full', async () => {
  let payloadReads = 0;
  const rows: any[] = [
    { id: 'msg_user', type: 'user', text: 'Actual latest authored prompt', time: { created: 1 } },
    { id: 'msg_assistant', type: 'assistant', agent: 'ordinary-agent', time: { created: 2 },
      get content() { payloadReads++; throw new Error('Unused S9 payload was normalized'); } },
    { id: 'msg_synthetic', type: 'synthetic', text: 'Not authored', time: { created: 3 } },
  ];
  const history = createHookHistory({ messages: async () => rows });
  const entry = await history.enter('ses_facts', { storeOnly: true });
  expect(entry.deps.historyAvailable!('ses_facts')).toBe(true);
  expect(entry.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: 'Actual latest authored prompt' }]);
  expect(entry.lookup('msg_assistant')?.info.agent).toBe('ordinary-agent');
  expect(entry.lookup('msg_assistant')?.parts).toEqual([]);
  expect(entry.lookup('msg_synthetic')?.parts).toEqual([{ type: 'text', text: '', synthetic: true }]);
  expect(payloadReads).toBe(0);
  expect(() => materializeHistory(rows, 'ses_oracle')).toThrow('Unused S9 payload was normalized');
  expect(payloadReads).toBe(1);
});
