/** CP-stm-107: the actual v2 sams_status adapter must preserve CP-104's host-store funnel. */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { registerTools } from '../../src/host/v2/tools.js';
import { funnelReader } from '../../src/host/v2/console-funnel.js';
import { probeSessionDatabase } from '../../src/host/v2/session-db.js';
import { readFunnel, FUNNEL_MAX_MESSAGE_BYTES } from '../../src/console/funnel.js';
import { world, call, text } from '../host/v2/p2-fixtures.js';
import { v2Database, seedSession, seedMessage } from '../host/v2/fixtures/v2-db.js';

test('v2 registered console reads native final content and authored opening, not synthetic/tool/reasoning text', async () => {
  const f = await world(), root = mkdtempSync(join(tmpdir(), 'cp107-console-')), file = join(root, 'opencode.db');
  const host = v2Database(file), now = Date.now();
  const stale = 'stale: p2-fixture:1 — says a; now b, per c';
  const unfindable = 'unfindable: p2-fixture:1 — searched a; found via b';
  f.db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,content_hash)
    VALUES ('p2-fixture:1','observation','Fixture entry','A real local entry','agent','fixture')`).run();
  const session = (id: string, agent: string) => {
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
    seedSession(host, id, { parent: 'ses_root' });
  };
  const message = (sid: string, seq: number, type: string, data: object) => {
    seedMessage(host, sid, seq, type, data);
    host.query('UPDATE session_message SET time_created=? WHERE session_id=? AND seq=?').run(now - 20000 + seq * 1000, sid, seq);
  };
  session('ses_child', 'partner-gpt'); session('ses_sm', 'state-manager'); session('ses_sent', 'associate-gpt');
  message('ses_child', 1, 'assistant', { content: [{ type: 'text', text: 'Old answer without a block.' }] });
  message('ses_child', 2, 'assistant', { content: [
    { type: 'reasoning', text: `SAMS check:\n- ${unfindable}` },
    { type: 'tool', state: { content: [{ type: 'text', text: `SAMS check:\n- ${unfindable}` }] } },
    { type: 'text', text: 'Done.' }, { type: 'text', text: `SAMS check:\n- ${stale}\n- ${unfindable}\n` },
  ] });
  message('ses_sm', 1, 'synthetic', { text: `SAMS check:\n- ${unfindable}` });
  message('ses_sm', 2, 'user', { text: `Request.\n\n## SAMS check reports\n- ${stale} (from ses_child / partner-gpt)\n` });
  message('ses_sm', 3, 'user', { text: `Later request.\nSAMS check:\n- ${unfindable}\n` });
  message('ses_sent', 1, 'assistant', { content: [{ type: 'text', text: 'SAMS check: sent to state-manager' }] });
  host.close();
  try {
    await registerTools(f.host, f.activation, f.deps as unknown as SAMSPluginState, { OPENCODE_DB: file });
    const report = JSON.parse(text(await f.host.invoke('sams_status', { console_days: 7 }, call('ses_console')) as any));
    expect(report.console.projects[0].funnel).toMatchObject({ state: 'complete', written: 2,
      written_by_kind: { stale: 1, unfindable: 1 }, sent_markers: 1, forwarded: 1, recorded: 0, misled_ratings: 0,
      forwarded_share_within_7_days: 0.5, coverage: { host_store: 'read', written: 'complete', forwarded: 'complete' },
      examples: { written: [stale, unfindable], not_forwarded: [unfindable] } });
    expect(f.deps.sessionDb).toBeNull(); // Never hand a native store to the legacy indexer/history readers.
  } finally { await f.activation.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test('native mapping produces byte-identical funnel JSON to v1 for equivalent stored text and timestamps', async () => {
  const f = await world(), native = v2Database(), legacy = new Database(':memory:'), now = Date.now();
  legacy.exec('CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT); CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,data TEXT)');
  const line = 'stale: p2-fixture:1 — says a; now b, per c';
  for (const [id, agent] of [['ses_child','partner-gpt'], ['ses_sm','state-manager'], ['ses_empty','assistant-sonnet']]) {
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
    seedSession(native, id, { parent: 'ses_root' }); legacy.query('INSERT INTO session VALUES (?,?)').run(id, 'ses_root');
  }
  const add = (sid: string, seq: number, role: string, pieces: string[]) => {
    const id = `msg_${sid}_${seq}`, at = now - 5000 + seq * 1000;
    seedMessage(native, sid, seq, role, role === 'assistant' ? { content: pieces.map(text => ({ type: 'text', text })) } : { text: pieces.join('\n') }, id);
    native.query('UPDATE session_message SET time_created=? WHERE id=?').run(at, id);
    legacy.query('INSERT INTO message VALUES (?,?,?,?)').run(id, sid, at, JSON.stringify({ role }));
    for (const [i, text] of pieces.entries()) legacy.query('INSERT INTO part VALUES (?,?,?)').run(`${id}_${i}`, id, JSON.stringify({ type: 'text', text }));
  };
  try {
    add('ses_child', 1, 'assistant', ['Before.']); add('ses_child', 2, 'assistant', ['Done.', `SAMS check:\n- ${line}`]);
    add('ses_sm', 3, 'user', [`Request.\nSAMS check reports:\n- ${line}`]);
    const input = { db: f.db, sinceMs: now - 86400000, untilMs: now, ownEntry: () => true };
    expect(JSON.stringify(readFunnel({ ...input, hostDb: null, funnelHost: () => funnelReader(native) })))
      .toBe(JSON.stringify(readFunnel({ ...input, hostDb: legacy })));
  } finally { native.close(); legacy.close(); }
});

test('native reads honor window end and chronological time/ID ordering, not array/tool payload order', async () => {
  const f = await world(), db = v2Database(), now = Date.now(), line = 'stale: x:1 — old final';
  seedSession(db, 'ses_child', { parent: 'ses_root' });
  f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_child',datetime('now','-1 hour'),'partner-gpt','ses_root')").run();
  seedMessage(db, 'ses_child', 9, 'assistant', { content: [{ type: 'text', text: `SAMS check:\n- ${line}` }] }, 'msg_z');
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [{ type: 'text', text: 'Earlier same-time message.' }] }, 'msg_a');
  seedMessage(db, 'ses_child', 10, 'assistant', { content: [{ type: 'text', text: 'Later resumed answer.' }] }, 'msg_new');
  db.query("UPDATE session_message SET time_created=CASE WHEN id='msg_new' THEN ? ELSE ? END").run(now + 1000, now - 1000);
  try {
    const input = { db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: now - 86400000, ownEntry: () => true };
    expect(readFunnel({ ...input, untilMs: now })).toMatchObject({ written: 1, examples: { written: [line] } });
    expect(readFunnel(input)).toMatchObject({ state: 'complete', written: 0 });
  } finally { db.close(); }
});

test('a completed compaction is the final assistant summary, not an invitation to count the preceding report again', async () => {
  const f = await world(), db = v2Database(); seedSession(db, 'ses_child', { parent: 'ses_root' });
  f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_child',datetime('now','-1 hour'),'partner-gpt','ses_root')").run();
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [{ type: 'text', text: 'SAMS check:\n- stale: x:1 — prior final' }] });
  seedMessage(db, 'ses_child', 2, 'compaction', { status: 'completed', summary: 'A later assistant summary without a report.' });
  seedMessage(db, 'ses_child', 3, 'compaction', { status: 'running', summary: 'Not yet a final assistant summary.' });
  const now = Date.now(), cutoff = now - 1500;
  db.query('UPDATE session_message SET time_created=? + seq * 1000').run(now - 4000);
  const read = (untilMs?: number) => readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, untilMs, ownEntry: () => true });
  try {
    expect(read(cutoff)).toMatchObject({ state: 'complete', written: 0 });
    db.query("UPDATE session_message SET data=json_set(data,'$.native.messages',json('[]')) WHERE seq=2").run();
    expect(read(cutoff)).toMatchObject({ state: 'unknown', written: null, coverage: { written: 'unknown' },
      reason: expect.stringContaining('provider compaction') });
    db.query("UPDATE session_message SET data=json_set(data,'$.native.messages',NULL) WHERE seq=2").run();
    expect(read(cutoff)).toMatchObject({ state: 'complete', written: 0 }); // Core treats JSON null as local, not provider replay.
    db.query("UPDATE session_message SET data=json_set(data,'$.providerContext',json('{}')) WHERE seq=2").run();
    expect(read(cutoff)).toMatchObject({ state: 'unknown', written: null, reason: expect.stringContaining('provider compaction') });
    expect(read()).toMatchObject({ state: 'unknown', written: null, reason: expect.stringContaining('unfinished compaction') });
    db.query("UPDATE session_message SET data=json_set(data,'$.status','failed') WHERE seq=3").run();
    expect(read()).toMatchObject({ state: 'unknown', written: null, reason: expect.stringContaining('unfinished compaction') });
  } finally { db.close(); }
});

test('native session_part is authoritative over empty or stale inline text, in ordinal order; tool-only parts do not fall back', async () => {
  const f = await world(), db = v2Database(), line = 'stale: x:1 — in authoritative parts';
  seedSession(db, 'ses_child', { parent: 'ses_root' });
  f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_child',datetime('now','-1 hour'),'partner-gpt','ses_root')").run();
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [] });
  const id = 'msg_ses_child_1', reader = funnelReader(db);
  const part = (ordinal: number, type: string, data: object) => db.query('INSERT INTO session_part(message_id,session_id,ordinal,type,time_created,time_updated,data) VALUES (?,?,?,?,1,1,?)')
    .run(id, 'ses_child', ordinal, type, JSON.stringify({ type, ...data }));
  part(8, 'text', { text: `SAMS check:\n- ${line}` }); part(2, 'text', { text: 'Done.' });
  part(5, 'tool', { state: { content: [{ type: 'text', text: 'SAMS check:\n- stale: x:2 — tool payload' }] } });
  const read = () => readFunnel({ db: f.db, hostDb: null, funnelHost: () => reader, sinceMs: Date.now() - 86400000, ownEntry: () => true });
  try {
    expect(read()).toMatchObject({ state: 'complete', written: 1, examples: { written: [line] } });
    db.query("UPDATE session_message SET data=json_set(data,'$.content',json(?)) WHERE id=?")
      .run(JSON.stringify([{ type: 'text', text: 'SAMS check:\n- stale: x:3 — stale inline' }]), id);
    expect(read()).toMatchObject({ written: 1, examples: { written: [line] } });
    db.query("DELETE FROM session_part WHERE type='text'").run();
    expect(read()).toMatchObject({ state: 'complete', written: 0 });
    db.exec('DELETE FROM session_part');
    expect(read()).toMatchObject({ written: 1, examples: { written: ['stale: x:3 — stale inline'] } });
    expect(db.inTransaction).toBe(false);
  } finally { db.close(); }
});

test('the native-only part dependency fails honestly without disabling the existing P4 bulk contract', async () => {
  const f = await world(), db = v2Database(); db.exec('DROP TABLE session_part');
  try {
    expect(() => probeSessionDatabase(db)).not.toThrow();
    expect(readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: 0, ownEntry: () => true }))
      .toMatchObject({ state: 'unknown', coverage: { host_store: 'unavailable' }, reason: expect.stringContaining('session_part missing') });
  } finally { db.close(); }
});

test('empty-part exact fit and lone-surrogate decoded growth preserve v1 bytes and clipping by construction', async () => {
  for (const [index, pieces] of [['', '', 'x'.repeat(FUNNEL_MAX_MESSAGE_BYTES - 2)], ['\ud800'.repeat(21000)]].entries()) {
    const f = await world(), native = v2Database(), legacy = new Database(':memory:');
    legacy.exec('CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT); CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,data TEXT)');
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_child',datetime('now','-1 hour'),'partner-gpt','ses_root')").run();
    seedSession(native, 'ses_child', { parent: 'ses_root' }); legacy.exec("INSERT INTO session VALUES ('ses_child','ses_root')");
    seedMessage(native, 'ses_child', 1, 'assistant', { content: pieces.map(text => ({ type: 'text', text })) }, 'msg_parts');
    legacy.query("INSERT INTO message VALUES ('msg_parts','ses_child',1000,?)").run(JSON.stringify({ role: 'assistant' }));
    for (const [i, text] of pieces.entries()) legacy.query("INSERT INTO part VALUES (?,'msg_parts',?)").run(`part_${i}`, JSON.stringify({ type: 'text', text }));
    try {
      const reader = funnelReader(native), input = { db: f.db, sinceMs: Date.now() - 86400000, ownEntry: () => true };
      const nativeText = reader.messageText('ses_child', 'last-assistant', Date.now())!;
      if ('unknown' in nativeText) throw new Error(nativeText.unknown);
      expect(nativeText.clipped).toBe(index === 1);
      expect(Buffer.byteLength(nativeText.text)).toBeLessThanOrEqual(FUNNEL_MAX_MESSAGE_BYTES);
      if (!index) expect(Buffer.byteLength(nativeText.text)).toBe(FUNNEL_MAX_MESSAGE_BYTES);
      expect(JSON.stringify(readFunnel({ ...input, hostDb: null, funnelHost: () => reader }))).toBe(JSON.stringify(readFunnel({ ...input, hostDb: legacy })));
    } finally { native.close(); legacy.close(); }
  }
});

test('native handover copies cannot replace the original final or authored request; non-text copy markers remain originals', async () => {
  const f = await world(), db = v2Database(), line = 'stale: x:1 — original report';
  for (const [id, agent] of [['ses_child','partner-gpt'], ['ses_sm','state-manager']]) {
    seedSession(db, id, { parent: 'ses_root' });
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
  }
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [{ type: 'text', text: `SAMS check:\n- ${line}` }] }, 'msg_a_original');
  seedMessage(db, 'ses_child', 2, 'assistant', { content: [{ type: 'text', text: 'Context-managed replay without the report.' }], metadata: { acf: { copyOf: 'msg_a_original' } } }, 'msg_z_copy');
  seedMessage(db, 'ses_sm', 1, 'user', { text: `SAMS check reports:\n- ${line}` }, 'msg_z_original');
  seedMessage(db, 'ses_sm', 2, 'user', { text: 'Rewritten replay without the forwarded report.', metadata: { acf: { copyOf: '' } } }, 'msg_a_copy');
  db.exec('UPDATE session_message SET time_created=1000');
  const read = () => readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true });
  try {
    expect(read()).toMatchObject({ state: 'complete', written: 1, forwarded: 1, forwarded_share_within_7_days: 1 });
    db.query("UPDATE session_message SET data=json_set(data,'$.metadata.acf.copyOf',json('false')) WHERE id='msg_z_copy'").run();
    expect(read()).toMatchObject({ state: 'complete', written: 0, forwarded: 1 });
  } finally { db.close(); }
});

test('the native opening skips files-only/empty text to find the first authored text, not a counterfactual v1 part', async () => {
  const f = await world(), db = v2Database(); seedSession(db, 'ses_sm', { parent: 'ses_root' });
  f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_sm',datetime('now','-1 hour'),'state-manager','ses_root')").run();
  seedMessage(db, 'ses_sm', 1, 'user', { text: '', files: [{ url: 'fixture-only' }] });
  seedMessage(db, 'ses_sm', 2, 'user', { text: 'SAMS check reports:\n- stale: x:1 — later request' });
  try {
    const read = () => readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true });
    expect(read())
      .toMatchObject({ state: 'complete', written: 0, forwarded: 1,
        coverage: { written: 'complete', forwarded: 'complete' } });
    db.query("UPDATE session_message SET data=json_set(data,'$.metadata.acf.importedV1',json('true')) WHERE seq=1").run();
    expect(read()).toMatchObject({ state: 'unknown', forwarded: null, reason: expect.stringContaining('imported-v1') });
  } finally { db.close(); }
});

test('unknown causes count affected sessions, retaining a separately partial numeric figure', async () => {
  const f = await world(), db = v2Database();
  for (const [id, agent] of [['ses_a','partner-gpt'], ['ses_b','associate-opus'], ['ses_sm','state-manager']]) {
    seedSession(db, id, { parent: 'ses_root' });
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
    if (id !== 'ses_sm') seedMessage(db, id, 1, 'assistant', { content: [], metadata: { acf: { importedV1: true } } });
  }
  try {
    const result = readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true });
    expect(result).toMatchObject({ state: 'unknown', written: null, forwarded: 0, coverage: { written: 'unknown', forwarded: 'partial' } });
    expect(result.reason).toContain('written: 2 sessions: selected imported-v1 message');
    expect(result.reason).toContain('forwarded: 1 state-manager session without a findable request');
  } finally { db.close(); }
});

test('native UTF-8 spans stay within 64KiB including empty-part newlines; clipped figures are partial', async () => {
  const f = await world(), db = v2Database(), now = Date.now(), line = 'stale: x:1 — says a; now b, per c';
  seedSession(db, 'ses_child', { parent: 'ses_root' }); seedSession(db, 'ses_sm', { parent: 'ses_root' });
  for (const [id, agent] of [['ses_child','partner-gpt'], ['ses_sm','state-manager']])
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [{ type: 'text', text: '🧪'.repeat(20000) },
    { type: 'text', text: `\nSAMS check:\n- ${line}` }, { type: 'text', text: '' }, { type: 'text', text: '' }] });
  seedMessage(db, 'ses_sm', 2, 'user', { text: `SAMS check reports:\n- ${line}\n\n${'é'.repeat(40000)}` });
  try {
    const reader = funnelReader(db), final = reader.messageText('ses_child', 'last-assistant', now)!;
    expect('unknown' in final).toBe(false);
    if ('unknown' in final) throw new Error(final.unknown);
    expect(Buffer.byteLength(final.text)).toBeLessThanOrEqual(FUNNEL_MAX_MESSAGE_BYTES);
    expect(final.text).not.toContain('\uFFFD');
    expect(final.text).toEndWith(`SAMS check:\n- ${line}\n\n`);
    expect(readFunnel({ db: f.db, hostDb: null, funnelHost: () => reader, sinceMs: now - 86400000, ownEntry: () => true }))
      .toMatchObject({ state: 'partial', written: 1, forwarded: 1, coverage: { written: 'partial', forwarded: 'partial',
        unread: { final_messages_clipped: 1, opening_messages_clipped: 1 } } });
  } finally { db.close(); }
});

test('native missing sessions affect only their populations; textless final and absent opening stay distinct', async () => {
  const f = await world(), db = v2Database();
  for (const [id, agent, parent] of [['ses_missing_child','partner-gpt','ses_root'], ['ses_missing_sm','state-manager','ses_root'],
    ['ses_missing_top','principal-opus',null], ['ses_quiet','assistant-sonnet','ses_root'], ['ses_no_request','state-manager','ses_root']])
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,?)").run(id, agent, parent);
  seedSession(db, 'ses_quiet', { parent: 'ses_root' }); seedSession(db, 'ses_no_request', { parent: 'ses_root' });
  seedMessage(db, 'ses_no_request', 1, 'synthetic', { text: 'Not an authored opening.' });
  try {
    expect(readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true }))
      .toMatchObject({ state: 'partial', written: 0, forwarded: 0, coverage: { written: 'partial', forwarded: 'partial', unread: {
        subagent_sessions_not_in_host_store: 1, state_manager_sessions_not_in_host_store: 1, state_manager_requests_not_found: 1 },
        not_affecting_coverage: { top_level_sessions_not_in_host_store: 1, subagent_sessions_without_final_message: 1 } } });
  } finally { db.close(); }
});

test('unrecoverable imported-v1 provenance makes only the affected figure unknown, never a plausible substitute count', async () => {
  const f = await world(), db = v2Database();
  for (const [id, agent] of [['ses_child','partner-gpt'], ['ses_sm','state-manager']]) {
    seedSession(db, id, { parent: 'ses_root' });
    f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now','-1 hour'),?,'ses_root')").run(id, agent);
  }
  seedMessage(db, 'ses_child', 1, 'assistant', { metadata: { acf: { importedV1: true } }, content: [{ type: 'text', text: 'SAMS check: sent to state-manager' }] });
  seedMessage(db, 'ses_sm', 2, 'user', { text: 'SAMS check reports:\n- stale: x:1 — report' });
  const read = () => readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true });
  try {
    expect(read()).toMatchObject({ state: 'unknown', written: null, written_by_kind: {}, sent_markers: null, forwarded: 1,
      forwarded_share_within_7_days: null, reason: expect.stringContaining('imported-v1'), coverage: { host_store: 'read', written: 'unknown', forwarded: 'complete' } });
    db.query("UPDATE session_message SET data=json_set(data,'$.metadata.acf.importedV1','true') WHERE type='assistant'").run();
    expect(read()).toMatchObject({ state: 'complete', written: 0, sent_markers: 1, forwarded: 1 }); // A string is not Core's boolean marker.
    db.query("UPDATE session_message SET data=json_set(data,'$.metadata.acf.importedV1',json('true')) WHERE type='user'").run();
    expect(read()).toMatchObject({ state: 'unknown', written: 0, sent_markers: 1, forwarded: null,
      coverage: { written: 'complete', forwarded: 'unknown' } });
  } finally { db.close(); }
});

test('missing or wrong-schema native stores are honestly unavailable and are never created by a console read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp107-console-missing-')), missing = join(root, 'absent.db'), wrong = join(root, 'wrong.db');
  const malformed = new Database(wrong); malformed.exec('CREATE TABLE session_v2(id TEXT)'); malformed.close();
  try {
    for (const file of [missing, wrong]) {
      const f = await world();
      await registerTools(f.host, f.activation, f.deps as unknown as SAMSPluginState, { OPENCODE_DB: file });
      const report = JSON.parse(text(await f.host.invoke('sams_status', { console_days: 7 }, call()) as any));
      expect(report.console.projects[0].funnel).toMatchObject({ state: 'unknown', written: null, forwarded: null,
        coverage: { host_store: 'unavailable' }, reason: expect.stringContaining(file === missing ? 'file unavailable' : 'schema unavailable') });
      await f.activation.cleanup();
    }
    expect(existsSync(missing)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('corrupt native final content is unreadable rather than a silently empty written figure', async () => {
  const f = await world(), db = v2Database(); seedSession(db, 'ses_child', { parent: 'ses_root' });
  f.db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_child',datetime('now','-1 hour'),'partner-gpt','ses_root')").run();
  seedMessage(db, 'ses_child', 1, 'assistant', { content: {} });
  try {
    expect(readFunnel({ db: f.db, hostDb: null, funnelHost: () => funnelReader(db), sinceMs: Date.now() - 86400000, ownEntry: () => true }))
      .toMatchObject({ state: 'unknown', written: null, forwarded: null, coverage: { host_store: 'unreadable' },
        reason: expect.stringContaining('content is not an array') });
  } finally { db.close(); }
});
