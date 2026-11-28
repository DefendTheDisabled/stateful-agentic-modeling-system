import { expect, test, spyOn } from 'bun:test';
import type { EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import { publicProjection, readProjection, sessionOperations, todoStatus, listSessions, notInScope } from '../../../src/host/v2/session-tools.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fakeHost } from './fake-host.js';
import { world, call } from './p2-fixtures.js';
import { registerTools } from '../../../src/host/v2/tools.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v2Database, seedSession, seedMessage, listScope } from './fixtures/v2-db.js';

const model = { providerID: 'fixture', id: 'served' };
/** These tests exercise list mechanics (dates, limits, statements), not the target scope (SAMS-02): every row is a candidate. */
const everyRow = { admits: () => true };
/** An absolute folder on this platform: the session tools' scope attributes sessions by their own absolute directory. */
const HOME_DIR = process.platform === 'win32' ? 'C:/p4-session-tools' : '/p4-session-tools';
/**
 * The fixture world with its Location, and the sessions it seeds, in HOME_DIR, and a host opt-in rule that admits every
 * folder. With no workspace the tools then reach this project's own sessions (SAMS-02).
 */
async function homeWorld() {
  const f = await world();
  f.host.location.directory = HOME_DIR;
  (f.deps as Record<string, unknown>).host = { sessionDirectoryAdmits: () => true };
  return f;
}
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
  const f = await homeWorld();
  f.host.sessions.set('ses_a', { id: 'ses_a', agent: 'second', projectID: 'p', title: 'A title', location: { directory: HOME_DIR } });
  f.host.messageRows.set('ses_a', conversation().map((message, i) => ({ seq: i * 3 + 2, message })));
  const spy = spyOn(f.host.session, 'messages');
  const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { throw new Error('Per-session tools must never query SQL'); });
  const result = await ops.read({ session_id: 'ses_a', limit: 99 }) as ReturnType<typeof publicProjection>;
  expect(result[0].content).toBe('Before compaction');
  expect(spy.mock.calls[0][0]).toEqual({ sessionID: 'ses_a', order: 'asc' });
  expect(await ops.info({ session_id: 'ses_a' })).toMatchObject({ title: 'A title', message_count: 8,
    agents_used: ['specialist','compaction','second'], has_todos: null, indexed: false, opencode_project_id: 'p' });
  // SAMS-02: an absent session gets the same answer as one outside the scope.
  expect(await ops.read({ session_id: 'ses_missing' })).toEqual({ error: notInScope('ses_missing') });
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

test('P4 public reads and info exclude text copyOf; native listing labels counts that include copies', async () => {
  const f = await homeWorld(), db = v2Database();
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
    f.host.sessions.set('ses_a', { id: 'ses_a', agent: 'second', projectID: 'p', title: 'Copy fixture', location: { directory: HOME_DIR } });
    f.host.messageRows.set('ses_a', rows.map((message, i) => ({ seq: i + 1, message })));
    let sqlOpens = 0;
    const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { sqlOpens++; throw new Error('No per-session SQL'); });
    expect(await ops.list({ limit: 201, project: 'all' })).toEqual({ error: 'session_list limit must be an integer from 0 to 200 (default 50)' });
    expect(sqlOpens).toBe(0);
    expect(await ops.read({ session_id: 'ses_a', limit: 99 })).toEqual(projected);
    expect(await ops.info({ session_id: 'ses_a' })).toMatchObject({ message_count: projected.length, has_todos: null,
      agents_used: ['specialist', 'compaction', 'second'], date_range: { last: new Date(1000).toISOString() } });
    seedSession(db, 'ses_a');
    for (const [index, message] of rows.entries()) seedMessage(db, 'ses_a', index + 1, message.type, message, message.id);
    const listed = listSessions(db, {}, listScope(), new Map([['p', 'test']]))[0];
    expect(listed.message_count).toBe(2 * projected.length + 1);
    expect(listed.message_count_basis).toBe('Includes handover copies and all compactions');
    expect(listed.agents).toEqual(['second', 'compaction']);
    expect(listSessions(db, { from_date: '1970-01-01T00:01:00Z' }, listScope(), new Map())).toEqual([]);
  } finally { await f.activation.cleanup(); f.db.close(); db.close(); }
});

test('P4-T1 list uses exact directory plus own certificates, origin, overlapping activity, and activity order', () => {
  const db = v2Database();
  try {
    seedSession(db,'ses_a', { updated: 59_999 });
    seedSession(db,'ses_b',{ directory: 'C:/repository/sub-b', parent: 'ses_a', updated: 180_000, agent: 'second' });
    seedSession(db,'ses_tie',{ directory: 'C:/repository/sub-b', created: 120_999, updated: 180_000 });
    seedSession(db,'ses_late',{ directory: 'C:/repository/sub-b', created: 121_000, updated: 180_001 });
    seedSession(db,'ses_foreign',{ project: 'other', directory: 'C:/other', updated: 200_000 });
    for (const [i, message] of conversation().entries()) seedMessage(db,'ses_a',i+1,message.type,message,message.id);
    seedMessage(db,'ses_b',1,'user',{text:'Older message in newer session'});
    seedMessage(db,'ses_b',2,'system',{text:'Administrative row'});
    const names = new Map([['p','test']]);
    expect(listSessions(db,{},listScope(),names).map(row => row.session_id)).toEqual(['ses_a']);
    const moved = listScope('C:/repository/sub-a', ['ses_b','ses_tie','ses_late']);
    expect(listSessions(db,{},moved,names).map(row => row.session_id)).toEqual(['ses_late','ses_tie','ses_b','ses_a']);
    expect(listSessions(db,{ origin:'delegated' },moved,names, { projectName:'owner' })).toEqual([{
      session_id:'ses_b', title:'', parent_id:'ses_a', origin:'delegated', project_name:'owner',
      message_count:1, message_count_basis:expect.stringContaining('handover copies'),
      first_date:'1970-01-01 00:00:01', last_date:'1970-01-01 00:00:02', agents:['second'],
    }]);
    const window = { from_date:'1970-01-01T01:01:00+01:00', to_date:'1970-01-01 00:02:00' };
    expect(listSessions(db,window,moved,names).map(row => row.session_id)).toEqual(['ses_tie','ses_b']);
    expect(listSessions(db,window,everyRow,names).map(row => row.session_id)).toEqual(['ses_foreign','ses_tie','ses_b']);
    expect(listSessions(db,{ ...window, limit:1 },moved,names)[0]).toMatchObject({
      session_id:'ses_tie', message_count:0, first_date:'', last_date:'', agents:[], origin:'direct',
    });
    expect(listSessions(db,{ ...window, origin:'direct' },moved,names).map(row => row.session_id)).toEqual(['ses_tie']);
    expect(listSessions(db,{ to_date:'1970-01-01',limit:1 },everyRow,names)[0].session_id).toBe('ses_foreign');
    expect(() => listSessions(db,{ from_date:'1970-02-30' },everyRow,names)).toThrow('Invalid from_date');
    db.exec('DROP TABLE session_message');
    expect(listSessions(db,{ limit:0 },listScope(),names)).toEqual([]);
    expect(listSessions(db,{ from_date:'2026-11-20' },listScope(),names)).toEqual([]);
    expect(() => listSessions(db,{},listScope(),names)).toThrow();
    expect(db.inTransaction).toBe(false);
  } finally { db.close(); }
});

test('P4 list fixes the page before message work, then uses only covering lookups and bodies of agent switches', () => {
  const db = v2Database(), scope = listScope();
  try {
    seedSession(db,'first_candidate',{ created:6000 });
    seedSession(db,'selected',{ updated:5000, agent:'current' });
    seedSession(db,'off_page',{ updated:4000 });
    // Make SQL eligibility a genuine superset: the latest candidate is withheld by attribution.
    const raw = db.query('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
    for (const [seq, type] of ['user','assistant','synthetic','compaction','system'].entries()) {
      raw.run(`bad_${seq}`,'selected',type,seq,seq*1000,seq*1000,'not json');
    }
    seedMessage(db,'selected',5,'agent-switched',{agent:'current',previous:'starting'});
    for (const [i, agent] of ['previous','previous'].entries()) seedMessage(db,'selected',6+i,'agent-switched',{agent});
    raw.run('off_page_poison','off_page','agent-switched',1,1,1,'not json');
    raw.run('withheld_poison','first_candidate','agent-switched',1,1,1,'not json');
    // Both Bun entry points matter: query() need not call prepare().
    const prepare = spyOn(db,'prepare'), query = spyOn(db,'query');
    const messageStatements = () => [...new Set([...prepare.mock.calls, ...query.mock.calls]
      .map(([sql]) => sql).filter(sql => /\bsession_message\b/i.test(sql)))];
    const attribute = scope.ownership.attribute.bind(scope.ownership);
    const attribution = spyOn(scope.ownership,'attribute').mockImplementation((directory, created) => {
      expect(messageStatements()).toEqual([]); // Not even a prepare before the final ownership check.
      return created === 6000 ? { kind:'withheld', reason:'ambiguous', key:'w1:c:/repository/sub-a' } : attribute(directory, created);
    });
    let statements: string[] = [];
    try {
      expect(listSessions(db,{ limit:1 },scope,new Map())).toMatchObject([{
        session_id:'selected', message_count:4, first_date:'1970-01-01 00:00:00', last_date:'1970-01-01 00:00:07',
        agents:['current','starting','previous','compaction'],
      }]);
      expect(attribution).toHaveBeenCalledTimes(2);
      statements = messageStatements();
    } finally { query.mockRestore(); prepare.mockRestore(); attribution.mockRestore(); }
    expect(statements).toHaveLength(2);
    const [stats, switches] = statements.map(sql => ({ sql,
      details: db.prepare<{detail:string},[string]>('EXPLAIN QUERY PLAN ' + sql).all('selected').map(row => row.detail),
    }));
    expect(stats.sql).not.toMatch(/\bdata\b|\bjson_\w+\s*\(/i);
    const searches = stats.details.filter(detail => /session_message\b.*INDEX/.test(detail));
    expect(searches).toHaveLength(4);
    expect(searches.every(detail => detail.includes('COVERING INDEX'))).toBe(true);
    expect(searches.filter(detail => detail.includes('session_message_session_time_created_id_idx'))).toHaveLength(2);
    expect(searches.filter(detail => detail.includes('session_message_session_type_seq_idx'))).toHaveLength(2);
    expect(switches.details.filter(detail => detail.includes('session_message'))).toEqual([
      expect.stringContaining('SEARCH session_message USING INDEX session_message_session_type_seq_idx (session_id=? AND type=?)'),
    ]);
    expect(switches.sql).toMatch(/WHERE session_id = \? AND type = 'agent-switched'/);
    // Without the page bound, the confusable malformed switch really fails.
    expect(() => listSessions(db,{ limit:200 },everyRow,new Map())).toThrow('malformed JSON');
    expect(db.inTransaction).toBe(false);
  } finally { db.close(); }
});

test('P4 list defaults to 50 and rejects limits above 200, before any select', () => {
  const db = v2Database();
  try {
    db.transaction(() => { for (let i = 0; i < 201; i++) seedSession(db,`ses_${i}`, { updated:i+1 }); })();
    // This old session is outside even the 200-row page. Enriching all rows before limiting would throw.
    db.query('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run('off_page','ses_0','agent-switched',1,1,1,'not json');
    const recent = listSessions(db,{},everyRow,new Map());
    expect(recent).toHaveLength(50);
    expect(recent.at(-1)?.session_id).toBe('ses_151');
    expect(listSessions(db,{ limit:200 },listScope(),new Map())).toHaveLength(200);
    const prepare = spyOn(db,'prepare'), query = spyOn(db,'query');
    try {
      for (const limit of [201, 1.1, -1]) expect(() => listSessions(db,{ limit },everyRow,new Map())).toThrow('integer from 0 to 200');
      expect(prepare).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally { prepare.mockRestore(); query.mockRestore(); }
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
  const f = await homeWorld();
  f.host.sessions.set('ses_v2',{id:'ses_v2',location:{directory:HOME_DIR}});
  f.host.sessions.set('ses_other',{id:'ses_other',location:{directory:'C:/other-project'}});
  const ops = sessionOperations(f.host, f.deps as unknown as SAMSPluginState, () => { throw new Error('No host SQL for search'); });
  const result = await ops.search({ query:'nothing-indexed', session_id:'ses_v2' });
  expect(result).toMatchObject({ unavailable: true, error: 'session store unavailable', reason: 'No host SQL for search' });
  expect(result).not.toHaveProperty('results');
  expect(await ops.homeHint('ses_v2')).toBe(`Session home: ${HOME_DIR}.`);
  // SAMS-02: without a workspace another folder's session is out of scope, and it is answered as an absent one is.
  expect(await ops.homeHint('ses_other')).toBe(notInScope('ses_other'));
  expect(await ops.homeHint('ses_missing')).toBe(notInScope('ses_missing'));
  // A lookup that fails before the scope is decided gets the same answer, never the host's text.
  f.host.session.get = async () => { throw new Error('store offline: C:/other-project'); };
  expect(await ops.homeHint('ses_v2')).toBe(notInScope('ses_v2'));
});
