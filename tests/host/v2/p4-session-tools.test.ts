import { expect, test, spyOn } from 'bun:test';
import type { EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import { publicProjection, readProjection, sessionOperations, todoStatus, listSessions } from '../../../src/host/v2/session-tools.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fakeHost } from './fake-host.js';
import { world, call } from './p2-fixtures.js';
import { registerTools } from '../../../src/host/v2/tools.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v2Database, seedSession, seedMessage, listScope } from './fixtures/v2-db.js';

const model = { providerID: 'fixture', id: 'served' };
const row = (type: string, id: string, extra: object = {}) => ({ id: `msg_${id}`, type, time: { created: 1000 }, ...extra }) as EncodedSessionMessage;
const user = (id: string, text: string) => row('user', id, { text });
const assistant = (id: string, content: unknown[], extra: object = {}) => row('assistant', id, { agent: 'specialist', model, content, ...extra });
const write = (id: string, todos: unknown[], status = 'completed') => assistant(id, [{ type: 'tool', id: `call_${id}`, name: 'todowrite',
  time: { created: 1, completed: 2 }, state: { status, input: { todos }, content: [{ type: 'text', text: 'not public' }] } }]);
const conversation = () => [
  user('old', 'Before compaction'),
  row('synthetic', 'native', { text: 'Native non-authored input' }),
  row('idle', 'admin', { outcome: 'succeeded' }),
  assistant('tool', [{ type: 'tool', id: 'call_payload', name: 'read', time: { created: 1 },
    state: { status: 'completed', input: { secret: 'payload' }, content: [{ type: 'text', text: 'TOOL_PAYLOAD' }] } }]),
  row('compaction', 'summary', { status: 'completed', summary: 'Raw earlier summary', reason: 'manual' }),
  row('system', 'system', { text: 'SYSTEM_ADMIN' }),
  row('skill', 'skill', { skill: 'fixture', name: 'fixture', text: 'SKILL_ADMIN' }),
  row('shell', 'shell', { shellID: 's', command: 'echo shell', status: 'completed' }),
  row('agent-switched', 'switch', { agent: 'second' }),
  row('model-switched', 'model', { model }),
  row('location-switched', 'location', { location: { directory: 'C:/other' } }),
  assistant('answer', [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: 'Visible answer' }]),
  assistant('refused', [{ type: 'text', text: 'REFUSED_CONTENT' }], { finish: 'content-filter' }),
  row('synthetic', 'isc', { text: 'FOREIGN_NOTICE', metadata: { stored_notice: { producer: 'isc', key: 'x', kind: 'event' } } }),
  user('new', 'After compaction'),
];

test('P4-T1 projection is historical, text-only, role-filtered BEFORE paging; native synthetic counts, administrative rows do not', () => {
  const rows = conversation();
  expect(publicProjection(rows).map(row => [row.message_id, row.role, row.content])).toEqual([
    ['msg_old','user','Before compaction'], ['msg_native','user','Native non-authored input'],
    ['msg_tool','assistant',''], ['msg_summary','assistant','Raw earlier summary'],
    ['msg_answer','assistant','Visible answer'], ['msg_refused','assistant',''], ['msg_isc','user','FOREIGN_NOTICE'], ['msg_new','user','After compaction'],
  ]);
  const page = readProjection(rows, { session_id: 'ses_a', offset: 1, limit: 2 });
  expect(page.map(row => row.message_id)).toEqual(['msg_native', 'msg_tool']);
  expect(readProjection(rows, { session_id: 'ses_a', role: 'assistant', offset: 1, limit: 1 })[0].content).toBe('Raw earlier summary');
  expect(readProjection(rows, { session_id: 'ses_a', role: 'user', offset: 1, limit: 1, exclude_synthetic: true, exclude_textless_messages: true })).toEqual([]);
  expect(readProjection(rows, { session_id: 'ses_a', role: 'user', exclude_synthetic: true })[1]).toMatchObject({ content: '', has_synthetic: true });
  expect(JSON.stringify(readProjection(rows, { session_id: 'ses_a' }))).not.toMatch(/TOOL_PAYLOAD|PRIVATE_REASONING|REFUSED_CONTENT/);
  expect(readProjection(rows,{session_id:'ses_a',exclude_synthetic:true,exclude_textless_messages:true}).some(r=>r.content.includes('FOREIGN_NOTICE'))).toBe(false);
});

test('P4-T1 S9 explicit ascending, complete history and honest missing/decode/absent failures; info fields', async () => {
  const f = await world();
  f.host.sessions.set('ses_a', { id: 'ses_a', agent: 'second', projectID: 'p', title: 'A title' });
  f.host.messageRows.set('ses_a', conversation().map((message, i) => ({ seq: i * 3 + 2, message })));
  const spy = spyOn(f.host.session, 'messages');
  const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { throw new Error('Per-session tools must never query SQL'); });
  const result = await ops.read({ session_id: 'ses_a', limit: 99 }) as ReturnType<typeof publicProjection>;
  expect(result[0].content).toBe('Before compaction');
  expect(spy.mock.calls[0][0]).toEqual({ sessionID: 'ses_a', order: 'asc' });
  expect(await ops.info({ session_id: 'ses_a' })).toMatchObject({ title: 'A title', message_count: 8,
    agents_used: ['specialist','compaction','second'], has_todos: null, indexed: false, opencode_project_id: 'p' });
  expect(await ops.read({ session_id: 'ses_missing' })).toMatchObject({ unavailable: true, reason: expect.stringContaining('NotFound') });
  f.host.messageFailures.set('ses_a', new Error('MessageDecodeError: corrupt row'));
  expect(await ops.info({ session_id: 'ses_a' })).toMatchObject({ unavailable: true, reason: expect.stringContaining('corrupt row') });
  const missingS9 = { ...f.host, session: { ...f.host.session, messages: undefined } };
  expect(await sessionOperations(missingS9, f.deps as unknown as SAMSPluginState, () => { throw 0; }).read({ session_id: 'ses_a' }))
    .toMatchObject({ unavailable: true, reason: expect.stringContaining('S9 absent') });
  spy.mockRestore();
});

test('P4-T2 latest COMPLETED todowrite; all-completed nonempty, clear, failure, old before compaction, fork and staged revert', () => {
  const info = { id: 'ses_a', location: { directory: 'C:/test' } } as SessionInfo;
  const first = write('first', [{ content: 'Done', status: 'completed', priority: 'high' }]);
  const clear = write('clear', []), failed = write('failed', [{ content: 'Failed later' }], 'error');
  expect(todoStatus([first], info)).toEqual({ has_todos: true });
  expect(todoStatus([first,clear], info)).toEqual({ has_todos: false });
  expect(todoStatus([first,clear,failed], info)).toEqual({ has_todos: false });
  expect(todoStatus([first, conversation()[4]], info)).toEqual({ has_todos: true });
  expect(todoStatus([first], { ...info, fork: { sessionID: 'ses_parent', boundary: { type: 'through', messageID: first.id } } })).toEqual({ has_todos: true });
  expect(todoStatus([first,clear,failed], { ...info, revert: { messageID: clear.id } })).toEqual({ has_todos: true });
  expect(todoStatus([], info)).toMatchObject({ has_todos: null, todos_reason: expect.stringContaining('legacy-table-only') });
  expect(() => todoStatus([first], { ...info, revert: { messageID: 'msg_missing' } })).toThrow('boundary unavailable');
});

test('packet-f public tools exclude text copyOf before paging, info facts and bulk counts; non-text markers remain originals', async () => {
  const f = await world(), db = v2Database();
  const originals = [...conversation(), ...[null, false, 0, {}, []].map((copyOf, index) =>
    row('user', `nontext_${index}`, { text: `Non-text ${index}`, metadata: { acf: { copyOf } } }))];
  const copies = originals.map((message, index) => ({ ...message, id: `msg_copy_${index}`,
    time: { created: 99000 }, metadata: { ...message.metadata, acf: { copyOf: index ? message.id : '' } } }));
  const copyOnly = { ...write('copy_only', [{ content: 'Copied todo' }]), agent: 'copy-only-agent',
    metadata: { acf: { copyOf: 'msg_source_todo' } } } as EncodedSessionMessage;
  const rows = [...originals, ...copies, copyOnly], projected = publicProjection(originals);
  try {
    expect(publicProjection(rows)).toEqual(projected);
    expect(readProjection(rows, { session_id: 'ses_a', offset: 7, limit: 3 })).toEqual(projected.slice(7, 10));
    f.host.sessions.set('ses_a', { id: 'ses_a', agent: 'second', projectID: 'p', title: 'Copy fixture' });
    f.host.messageRows.set('ses_a', rows.map((message, i) => ({ seq: i + 1, message })));
    const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { throw new Error('No per-session SQL'); });
    expect(await ops.read({ session_id: 'ses_a', limit: 99 })).toEqual(projected);
    expect(await ops.info({ session_id: 'ses_a' })).toMatchObject({ message_count: projected.length, has_todos: null,
      agents_used: ['specialist', 'compaction', 'second'], date_range: { last: new Date(1000).toISOString() } });
    seedSession(db, 'ses_a');
    for (const [index, message] of rows.entries()) seedMessage(db, 'ses_a', index + 1, message.type, message, message.id);
    const listed = listSessions(db, {}, listScope(), new Map([['p', 'test']]))[0];
    expect(listed.message_count).toBe(projected.length);
    expect(listed.agents).not.toContain('copy-only-agent');
    expect(listSessions(db, { from_date: '1970-01-01T00:01:00Z' }, listScope(), new Map())).toEqual([]);
  } finally { await f.activation.cleanup(); f.db.close(); db.close(); }
});

test('BN S2/P4-T1 aggregate uses exact directory plus own certificates, parent origin, UTC bounds and latest-message order', async () => {
  const db = v2Database();
  try {
    seedSession(db,'ses_a'); seedSession(db,'ses_b',{ directory: 'C:/repository/sub-b', parent: 'ses_a' });
    seedSession(db,'ses_foreign',{ project: 'other', directory: 'C:/other' });
    for (const [i, message] of conversation().entries()) seedMessage(db,'ses_a',i+1,message.type,message,message.id);
    seedMessage(db,'ses_b',99,'user',{text:'Newest'});
    const names = new Map([['p','test']]);
    expect(()=>listSessions(db,{},listScope(),names)).not.toThrow();
    expect(listSessions(db,{},listScope(),names).map(row => row.session_id)).toEqual(['ses_a']);
    const moved = listScope('C:/repository/sub-a', ['ses_b']);
    expect(listSessions(db,{},moved,names).map(row => row.session_id)).toEqual(['ses_b','ses_a']);
    expect(listSessions(db,{},moved,names)[1].message_count).toBe(publicProjection(conversation()).length);
    expect(listSessions(db,{ origin:'delegated' },moved,names)[0]).toMatchObject({ session_id:'ses_b', parent_id:'ses_a', origin:'delegated' });
    expect(listSessions(db,{ from_date:'1970-01-01T00:01:00Z' },moved,names).map(row => row.session_id)).toEqual(['ses_b']);
    // Selected-project aggregation must not parse unrelated projects' full payloads.
    db.query("INSERT INTO session_message VALUES ('msg_bad_foreign','ses_foreign','assistant',100,100000,100000,'not json')").run();
    expect(()=>listSessions(db,{},listScope(),names)).not.toThrow();
    expect(()=>listSessions(db,{},null,names)).toThrow(); // all-scope really visits it
    db.exec('DROP TABLE session_message');
    expect(() => listSessions(db,{},listScope(),names)).toThrow();
  } finally { db.close(); }
});

test('P4-T8 actual adapter call ID reaches one-snapshot ancestry telemetry; configured output limits stay unknown',async()=>{
  const f=await world(),root=mkdtempSync(join(tmpdir(),'cp107-p4-call-id-')),file=join(root,'opencode.db');
  const db=v2Database(file);seedSession(db,'ses_root');seedSession(db,'ses_child',{parent:'ses_root'});db.close();
  try{
    await registerTools(f.host,f.activation,f.deps as unknown as SAMSPluginState,{OPENCODE_DB:file});
    const context={...call('ses_child'),id:'call_actual_native_107',messageID:'msg_actual_native_107'};
    await f.host.invoke('sams_get_state',{entry_ids:['p2-fixture:999']},context);
    const row=f.db.query<{host_call_id:string;root_session_id:string;root_evidence_json:string;payload_json:string},[]>('SELECT * FROM search_observations').get()!;
    expect(row.host_call_id).toBe(context.id);expect(row.root_session_id).toBe('ses_root');
    expect(JSON.parse(row.root_evidence_json)).toMatchObject({method:'host_capability',status:'root',chain:['ses_child','ses_root']});
    expect(JSON.parse(row.payload_json).produced).toMatchObject({native_truncation:null,output_limits:{status:'unknown'}});
  }finally{await f.activation.cleanup();rmSync(root,{recursive:true,force:true});}
});

test('P4/P7 search reports unavailable native source honestly; home hint uses unwrapped session.get', async () => {
  const f = await world();
  f.host.sessions.set('ses_v2',{id:'ses_v2',location:{directory:'C:/other-project'}});
  const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { throw new Error('No host SQL for search'); });
  const result = await ops.search({ query:'nothing-indexed', session_id:'ses_v2' });
  expect(result).toMatchObject({ unavailable: true, error: 'session store unavailable', reason: 'No host SQL for search' });
  expect(result).not.toHaveProperty('results');
  expect(await ops.homeHint('ses_v2')).toContain('C:/other-project');
  expect(await ops.homeHint('ses_missing')).toContain('unavailable');
});
