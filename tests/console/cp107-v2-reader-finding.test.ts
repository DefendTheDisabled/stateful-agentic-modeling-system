/** CP-stm-107 console follow-up: reusable explicit-path offline reads and actual sams_finding parent attribution. */
import { expect, test, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { registerTools } from '../../src/host/v2/tools.js';
import { openConsoleSessionReader } from '../../src/host/v2/console-funnel.js';
import { openSessionDatabase } from '../../src/host/v2/session-db.js';
import { world, call, text } from '../host/v2/p2-fixtures.js';
import { v2Database, seedSession, seedMessage } from '../host/v2/fixtures/v2-db.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { entryNumber, staleKey, unitRecordId } from '../../src/repair/keys.js';

test('offline explicit-path reader supplies native session metadata and exactly the bounded funnel text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp107-offline-')), file = join(root, 'explicit.db');
  const db = v2Database(file), line = 'stale: example:1 — source text';
  seedSession(db, 'ses_child', { parent: 'ses_parent' }); seedSession(db, 'ses_sm', { parent: 'ses_parent' });
  db.query("UPDATE session_v2 SET agent='partner-gpt',time_created=1234 WHERE id='ses_child'").run();
  seedMessage(db, 'ses_child', 1, 'assistant', { content: [{ type: 'text', text: `SAMS check:\n- ${line}` }] });
  seedMessage(db, 'ses_sm', 1, 'synthetic', { text: 'Not an authored opening.' });
  seedMessage(db, 'ses_sm', 2, 'user', { text: `SAMS check reports:\n- ${line}` });
  db.close();
  const before = Bun.hash(await Bun.file(file).arrayBuffer());
  try {
    const source = openConsoleSessionReader(file);
    try {
      expect(source.sessions(['ses_child'])).toEqual([{ id: 'ses_child', parent_id: 'ses_parent', agent: 'partner-gpt', time_created: 1234 }]);
      expect(source.sessions(['ses_child', 'ses_sm'])).toHaveLength(2); expect(source.sessions([])).toEqual([]);
      expect(source.messageText('ses_child', 'last-assistant', 10000)).toEqual({ text: `SAMS check:\n- ${line}`, at: 1000, clipped: false });
      expect(source.messageText('ses_sm', 'first-user', 10000)).toEqual({ text: `SAMS check reports:\n- ${line}`, at: 2000, clipped: false });
      expect(source.messageText('ses_missing', 'last-assistant', 10000)).toBeNull();
    } finally { source.close(); }
    const readOnly = openSessionDatabase(file);
    try { expect(readOnly.query('PRAGMA query_only').get()).toEqual({ query_only: 1 }); expect(() => readOnly.exec('DELETE FROM session_v2')).toThrow(); }
    finally { readOnly.close(); }
    expect(Bun.hash(await Bun.file(file).arrayBuffer())).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('offline reader refuses missing, independent-memory, wrong-schema and missing-part stores without creating them', () => {
  const root = mkdtempSync(join(tmpdir(), 'cp107-offline-refusal-')), missing = join(root, 'missing.db'), wrong = join(root, 'wrong.db'), old = join(root, 'no-parts.db');
  const malformed = new Database(wrong); malformed.exec('CREATE TABLE session_v2(id TEXT)'); malformed.close();
  const noParts = v2Database(old); noParts.exec('DROP TABLE session_part'); noParts.close();
  try {
    expect(() => openConsoleSessionReader(missing)).toThrow('file unavailable'); expect(existsSync(missing)).toBe(false);
    expect(() => openConsoleSessionReader(':memory:')).toThrow('independent reader');
    expect(() => openConsoleSessionReader(wrong)).toThrow('schema unavailable');
    expect(() => openConsoleSessionReader(old)).toThrow('session_part missing');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('offline reader opens a closed WAL-mode fixture without changing its main database contents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp107-offline-wal-')), file = join(root, 'closed.db');
  const db = v2Database(file); db.exec('PRAGMA journal_mode=WAL');
  seedSession(db, 'ses_closed', { parent: 'ses_parent' });
  seedMessage(db, 'ses_closed', 1, 'assistant', { content: [{ type: 'text', text: 'Closed WAL source text.' }] });
  db.close();
  const before = Bun.hash(await Bun.file(file).arrayBuffer());
  try {
    const reader = openConsoleSessionReader(file);
    try {
      expect(reader.sessions(['ses_closed'])).toMatchObject([{ id: 'ses_closed', parent_id: 'ses_parent' }]);
      expect(reader.messageText('ses_closed', 'last-assistant', 10000)).toMatchObject({ text: 'Closed WAL source text.', clipped: false });
    } finally { reader.close(); }
    expect(Bun.hash(await Bun.file(file).arrayBuffer())).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('registered v2 sams_finding binds a director-attributed repair that the null legacy path cannot bind', async () => {
  const f = await world(), root = mkdtempSync(join(tmpdir(), 'cp107-finding-')), file = join(root, 'opencode.db');
  // Attribution uses the existing native session API, even when no independently readable DB file exists.
  f.host.sessions.set('ses_sm', { id: 'ses_sm', parentID: 'ses_director' });
  const author = f.deps.sessionManager.getOrCreateSession(f.db, 'ses_author', '/p2-fixture', 'principal-opus').context;
  const sm = f.deps.sessionManager.getOrCreateSession(f.db, 'ses_sm', '/p2-fixture', 'state-manager').context;
  f.db.query("UPDATE sessions SET started_at=datetime('now','-1 minute') WHERE id='ses_sm'").run();
  const create = async (content: string, type = 'project_state') => (await writeEntry(f.db, {
    type, skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Native finding attribution fixture', content,
    compact_summary: 'A faithful native finding fixture summary.',
  } as any, null, author)).entry_id;
  try {
    const owner = await create('The original front owner.', 'decision'), sentence = `The front belongs to p2-fixture:${entryNumber(owner)}.`;
    const unit = await create(`${sentence} Other facts stand.`);
    const successor = (await supersedeEntry(f.db, { entry_id: owner, version: 1, new_content: 'The revised front owner.', reason: 'Fixture revision' } as any, null, author)).new_entry_id as string;
    f.db.query("UPDATE state_history SET created_at=datetime('now','-2 hours')").run();
    await updateEntry(f.db, { entry_id: unit, version: 1, on_behalf_of_session_id: 'ses_director', on_behalf_of_actor_id: 'principal-opus',
      content_edits: [{ op: 'replace', old_text: `p2-fixture:${entryNumber(owner)}`, new_text: `p2-fixture:${entryNumber(successor)}` }], reason: 'Repointed owner' } as any, null, sm);
    const args = { action: 'resolve', item: unitRecordId(staleKey(entryNumber(owner), 'superseded', sentence), entryNumber(unit)),
      outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'Repointed owner', trigger: 'notice' };
    const unbound = JSON.parse(text(await f.host.invoke('sams_finding', args, call('ses_sm')) as any));
    expect(JSON.stringify(unbound)).toContain('no write by this session');
    await registerTools(f.host, f.activation, f.deps as unknown as SAMSPluginState, { OPENCODE_DB: file });
    const get = spyOn(f.host.session, 'get').mockResolvedValue({ id: 'ses_wrong', parentID: 'ses_director' } as any);
    try {
      const mismatch = JSON.parse(text(await f.host.invoke('sams_finding', args, call('ses_sm')) as any));
      expect(JSON.stringify(mismatch)).toContain('no write by this session');
    } finally { get.mockRestore(); }
    const bound = JSON.parse(text(await f.host.invoke('sams_finding', args, call('ses_sm')) as any));
    expect(bound).toMatchObject({ disposition: 'corrected', latest_outcome: 'repaired', repair: { attribution: 'caller', attributed_session: 'ses_director' } });
    expect(existsSync(file)).toBe(false);
    expect(f.deps.sessionDb).toBeNull();
  } finally { await f.activation.cleanup(); rmSync(root, { recursive: true, force: true }); }
});
