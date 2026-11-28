/** CP-stm-107 BN: actual v2 hook/adapter boundaries that a textual merge cannot bring. */
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { startWorld, text as messagesText, deferred } from './p3-start-fixtures.js';
import { world, call, text } from './p2-fixtures.js';
import { writeEntry, supersedeEntry } from '../../../src/write/tools.js';
import { offerFor } from '../../../src/repair/queue.js';
import { START_FIT_KEY } from '../../../src/injection/start-fit.js';
import { sessionOperations } from '../../../src/host/v2/session-tools.js';
import { v2Database, seedSession, seedMessage, listScope } from './fixtures/v2-db.js';
import { bindDatabaseAdmission, setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { sessionSearchWithProject } from '../../../src/session/session-access.js';
import { resolveProjectFilter } from '../../../src/session/session-access.js';
import { fixture as stateFixture, federationFixture, OTHER, UUID } from '../../fixtures/cp084.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';

const FAULT = 'BN: the configured federation is currently unavailable; local state remains available.';
const fault = () => ({ key: 'bn-instance-federation-fault', text: FAULT });
test('BN F2: two native contexts under a persistent fault emit exactly one fault text', async () => {
  const f = await startWorld('allow', { federationFault: fault });
  try {
    f.add('ses_other');
    await f.admit(); await f.admit('ses_other');
    const requests = await Promise.all([f.prepare(), f.prepare('ses_other')]);
    requests.push(await f.prepare(), await f.prepare('ses_other'));
    expect(requests.map(r => messagesText([...r.messages, ...(r.tail ?? [])])).join('\n').split(FAULT)).toHaveLength(2);
  } finally { await f.close(); }
});

test('BN F2: clone store concurrency is single-flight; cancelled pending inbox text is not acknowledged', async () => {
  // Refuse is the existing fixture-only writer seam, not a production-mode grant.
  const f = await startWorld('refuse', { federationFault: fault }), entered = deferred(), gate = deferred();
  const original = f.host.session.synthetic.bind(f.host.session);
  let attempts = 0;
  f.host.session.synthetic = async input => {
    if (input.text === FAULT && ++attempts === 1) { entered.resolve(); await gate.promise; }
    return original(input);
  };
  try {
    f.add('ses_other'); f.add('ses_third');
    await f.admit(); await f.admit('ses_other'); await f.admit('ses_third');
    const first = f.prepare(); await entered.promise;
    await f.prepare('ses_other'); await f.prepare('ses_third');
    expect(attempts).toBe(1);
    gate.resolve(); await first;
    expect(f.host.waiting.get('ses_root')?.some(item => item.payload.text === FAULT)).toBe(true);
    f.host.waiting.set('ses_root', []); // Core cancelled the waiting item before promotion.
    await f.prepare('ses_other'); expect(attempts).toBe(2);
    await f.prepare('ses_other'); await f.prepare('ses_third');
    expect(attempts).toBe(2);
    const saved = [...f.host.messageRows.values()].flat().filter(row => row.message.type === 'synthetic' && row.message.text === FAULT);
    expect(saved).toHaveLength(1);
  } finally { gate.resolve(); await f.close(); }
});

test('BN F3: CP-104 offer is in the native stored start, never stable instructions, and obeys its off switch', async () => {
  for (const enabled of [true, false]) {
    const f = await startWorld('allow', { repairOffers: enabled });
    try {
      const make = (content: string, type: 'project_state' | 'decision' = 'project_state') => writeEntry(f.db, { type, content, title: 'BN offer fixture',
        compact_summary: 'A faithful fixture summary.', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE' }, null);
      const old = (await make('Original front owner.', 'decision')).entry_id;
      const name = (f.db.query("SELECT value FROM project_meta WHERE key='project_name'").get() as { value: string }).value;
      const sentence = `The relevance front belongs to ${name}:${old.split(':').at(-1)}.`;
      const unit = (await make(sentence)).entry_id;
      await supersedeEntry(f.db, { entry_id: old, version: 1, new_content: 'New front owner.', reason: 'BN fixture' }, null);
      f.db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(START_FIT_KEY, JSON.stringify({ version: 1,
        days: [{ day: '2026-10-29', at: '2026-10-29T12:00:00.000Z', session: 'fixture', notice_key: null, allowance: 25000,
          shortened: { backbone: 0, collaborators: 0, pins: 0 }, entries: { backbone: 0, collaborators: 0, pins: 0 },
          held_tokens: 1000, full_fit_tokens: 1000, over_share: 0, ids: [], ids_total: 0,
          stale_pointers: { total: 1, pairs: [[unit, 'content', old]] } }] }));
      const offer = offerFor(f.db, 'ses_sm'); expect(offer?.notice).toContain('## Item to check');
      f.add('ses_sm', 'state-manager');
      const admitted = await f.admit('ses_sm'); expect(admitted.notices).toHaveLength(1);
      const stored = messagesText(f.projected('ses_sm'));
      expect(stored.includes(offer!.notice)).toBe(enabled);
      expect(f.instructions.getStableInstructions('state-manager', false, 'ses_sm')).not.toContain('## Item to check');
      const request = await f.prepare('ses_sm');
      expect(messagesText([...request.messages, ...(request.tail ?? [])]).includes(offer!.notice)).toBe(enabled);
    } finally { await f.close(); }
  }
});

test('BN S2: native list uses Location directory, not the repository ID/canonical root; all stays in scope', async () => {
  const f = await world(), db = v2Database();
  try {
    seedSession(db, 'ses_a'); seedSession(db, 'ses_b', { directory: 'C:/repository/sub-b' });
    seedSession(db, 'ses_c', { project: 'other', directory: 'C:/other' });
    for (const sid of ['ses_a', 'ses_b', 'ses_c']) seedMessage(db, sid, 1, 'user', { text: sid });
    f.host.location.directory = 'C:/repository/sub-a';
    const state = { ...f.deps, readDb: f.db, sessionOwnership: listScope().ownership,
      host: { sessionDirectoryAdmits: () => true } } as unknown as SAMSPluginState;
    const ops = sessionOperations(f.host, state, () => db);
    expect((await ops.list({}) as Array<{ session_id: string }>).map(row => row.session_id)).toEqual(['ses_a']);
    // SAMS-02: with no workspace, 'all' is this project's sessions, not the whole OpenCode home.
    expect((await ops.list({ project: 'all' }) as Array<{ session_id: string }>).map(row => row.session_id)).toEqual(['ses_a']);
    expect(await ops.list({ project: 'missing' })).toMatchObject({ unavailable: true });
  } finally { db.close(); }
});

test('BN S2: native session_read uses CP-099 byte parts and lossless UTF-8 continuation through the generic adapter', async () => {
  const f = await world(), rows = [{ message_id: 'msg_huge', role: 'user', content: '雪\\\"'.repeat(5000) }];
  const backendArgs: unknown[] = [];
  f.deps.resolvedConfig = { ...f.deps.resolvedConfig, read_output_max_bytes: 4096 };
  f.deps.sessionOperations = { ...f.deps.sessionOperations, read: args => { backendArgs.push(args); return rows; } };
  let args: Record<string, unknown> = { session_id: 'ses_native', limit: 1 }, combined = '', parts = 0;
  while (parts++ < 40) {
    const result = text(await f.host.invoke('session_read', args, call()));
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(4096);
    const split = result.indexOf('\n'), header = JSON.parse(result.slice(0, split)).output_part;
    expect(header.messages[0]).toMatchObject({ message_id: 'msg_huge', position: 1 });
    combined += result.slice(split + 1);
    if (!header.continue_with) break;
    // Bun 1.3.14's asymmetric toMatchObject mutates the subject; don't corrupt the cursor we replay.
    expect(header.continue_with.session_id).toBe('ses_native'); expect(header.continue_with.limit).toBe(1);
    expect(typeof header.continue_with.output_cursor).toBe('string');
    args = header.continue_with;
  }
  expect(parts).toBeGreaterThan(1); expect(parts).toBeLessThan(40);
  expect(JSON.parse(combined)).toEqual(rows);
  expect(backendArgs.every(args => !Object.hasOwn(args as object, 'output_cursor'))).toBe(true);
});

test('BN errata S2: named session_search refuses and fanout reports partial failure before target existence/open; v1 no-op control works', async () => {
  const { db } = stateFixture(), fed = federationFixture(), remote = fed.project('outside', OTHER), sessions = v2Database();
  const before = fs.readFileSync(remote.dbPath), originalExists = fs.existsSync;
  let targetExistenceChecks = 0, refuse = true;
  const spy = spyOn(fs, 'existsSync').mockImplementation(path => {
    if (String(path) === remote.dbPath) targetExistenceChecks++;
    return originalExists(path);
  });
  bindDatabaseAdmission(fed.fed, path => { if (path === remote.dbPath && refuse) throw new Error('BN outside caller roots'); });
  setRemoteDatabaseAdmission();
  try {
    const resolved = resolveProjectFilter('outside', { projectPath: 'C:/current', projectName: 'own-name', samsProjectUuid: UUID }, fed.fed, null);
    await expect(sessionSearchWithProject(sessions, db, null, { query: 'needle' }, resolved, fed.fed)).rejects.toThrow('BN outside caller roots');
    const fanout = await sessionSearchWithProject(sessions, db, null, { query: 'needle' }, { scope: 'all' }, fed.fed);
    expect(fanout).toMatchObject({ partial_failures: [{ project: 'outside', error: 'BN outside caller roots' }] });
    expect(targetExistenceChecks).toBe(0); expect(fs.readFileSync(remote.dbPath)).toEqual(before);
    refuse = false;
    await expect(sessionSearchWithProject(sessions, db, null, { query: 'needle' }, resolved, fed.fed)).resolves.toBeDefined();
    expect(targetExistenceChecks).toBe(1);
  } finally { spy.mockRestore(); sessions.close(); remote.db.close(); fed.close(); db.close(); }
});
