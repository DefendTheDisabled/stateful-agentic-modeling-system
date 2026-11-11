/**
 * CP-104 day-14 review fixes (Artifacts_Agents/evidence/cp104/CP-104-day14-health-review.md §§3, 4, 6, 7):
 * (1) a SAMS check heading without a closing colon forwards its lines; (2) the funnel states, per figure and by cause,
 * what it could not read, and a session another host store served makes a figure partial only when it is in that
 * figure's population, and nothing after the window's end is read; (3) offer-session writes split at the recorded item
 * outcomes into later reuse and a bound on recorded items' work; (4) the ownership cue admits `remain`/`remains`. The
 * independent audit's findings (M1, S2, S3) have their own cases. Real-request fixtures are short verbatim prefixes of host messages.
 * Author: Partner-Opus (ses_e387b58ccffeOcYFeM4hEQ8gDa) 2026-11-10
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { executeFinding, parseNotes } from '../../src/repair/findings.js';
import { OWNERSHIP_CUE, entryNumber, staleKey, unitRecordId } from '../../src/repair/keys.js';
import { buildQueue } from '../../src/repair/queue.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { START_FIT_KEY } from '../../src/injection/start-fit.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';
import { projectConsole } from '../../src/console/console.js';
import { forwardedLines, isForwardHeading, readFunnel } from '../../src/console/funnel.js';

const NAME = 'cp104d14', UUID = '10410400-0000-4000-8000-000000001414', num = entryNumber;
const ctx = (session_id = 'ses_sm', agent_name = 'state-manager'): any => ({ session_id, agent_name, project_path: 'cp104-d14', session_index: 3,
  session_injected: true, entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1 });
const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });
function project(): Database {
  const { db } = createTestDb(); opened.push(db); seedProjectMeta(db, NAME);
  db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
  db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME); applySearchObservationSchema(db);
  return db;
}
function hostStore(): Database {
  const host = new Database(':memory:'); opened.push(host);
  host.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
  return host;
}
let mseq = 0;
function message(host: Database, session: string, role: 'user' | 'assistant', text: string, t: number, synthetic = false) {
  const id = `m${++mseq}`;
  host.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, session, t, JSON.stringify({ role }));
  host.query('INSERT INTO part VALUES (?, ?, ?, ?)').run(`p${mseq}`, id, session, JSON.stringify({ type: 'text', text, ...(synthetic ? { synthetic: true } : {}) }));
}
const row = (db: Database, id: string) => db.query<any, any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const pk = (db: Database, id: string) => row(db, id).id;
const create = async (db: Database, content: string, extra: any = {}) => (await writeEntry(db, { type: 'project_state', skip_audn: true,
  injection_priority: 'SEARCH_AVAILABLE', title: 'Day-14 fixture entry', content, compact_summary: 'A valid agent summary for this fixture entry.', ...extra } as any,
  null, ctx('ses_author', 'principal-opus'))).entry_id;
const update = (db: Database, id: string, extra: any, who = ctx()) =>
  updateEntry(db, { entry_id: id, version: row(db, id).version, reason: 'Day-14 fixture', ...extra } as any, null, who);
async function stale(db: Database, sentenceFor: (id: string) => string) {
  const owner = await create(db, 'The front owner. Budget is not approved.', { type: 'decision' }), sentence = sentenceFor(owner);
  const unit = await create(db, `${sentence} Other facts stand.`);
  const successor = (await supersedeEntry(db, { entry_id: owner, new_content: 'The current front owner. Budget is not approved.', reason: 'Revision' } as any,
    null, ctx('ses_author', 'principal-opus'))).new_entry_id as string;
  db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
  db.query("UPDATE state_history SET created_at=datetime('now','-2 hours') WHERE session_id='ses_author'").run();
  return { owner, unit, successor, sentence, item: unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit)) };
}
function sample(db: Database, pairs: Array<[string, 'content' | 'summary', string]>) {
  const at = new Date(Date.now() - 30000).toISOString();
  const day = { day: at.slice(0, 10), at, session: 'ses_start', notice_key: null, allowance: 25000, shortened: { backbone: 0, collaborators: 0, pins: 0 },
    entries: { backbone: 0, collaborators: 0, pins: 0 }, held_tokens: 1000, full_fit_tokens: 1000, over_share: 0, ids: [], ids_total: 0,
    stale_pointers: { total: pairs.length, pairs } };
  db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(START_FIT_KEY, JSON.stringify({ version: 1, days: [day] }));
}

describe('item 1: a SAMS check heading without a closing colon', () => {
  // Verbatim prefixes of real state-manager requests the day-14 funnel did not count (opencode.db message IDs).
  const OCP = '## SAMS check reports\n- stale: opencode-pr:1301 — says a closed snapshot episode kills the next Anthropic turn (2/2 incidents)'; // msg_18032fa67001I5eeVrj62aBmrs
  const CTX = "## SAMS check reports\n- stale: context-management:1314 — says execute-management is the automatic rebaseline boundary with S2's front rewrite"; // msg_18a067021001w31tlYCY9EYmVW
  const NUMBERED = '## 3. SAMS check reports (forward verbatim)\n\nstale: opencode-pr:2060 — says the old board remains operational and the new queue is inactive'; // msg_191b2d981001EGsLWjzNoO6C14
  const INT = '## SAMS check reports (forward and resolve)\n- stale: inter-coordination:99 — says the Interlink transfer is undecided/parked and no transfer follows'; // msg_186849ee00015eH7NXYzWrpBfe
  const LINE = 'stale: x:3 — says a; now b, per c';

  test('real headings without a colon forward their lines', () => {
    expect(forwardedLines(`Request.\n\n${OCP}\n\nReturn: each write's disposition.`)).toEqual([OCP.split('\n')[1].slice(2)]);
    expect(forwardedLines(CTX)).toHaveLength(1);
    expect(forwardedLines(NUMBERED)).toEqual([NUMBERED.split('\n')[2]]);
    expect(forwardedLines(INT)).toHaveLength(1);
    expect(forwardedLines(`**SAMS check reports**\n- ${LINE}\n`)).toEqual([LINE]);
    expect(forwardedLines(`### **SAMS check reports**\n- ${LINE}\n`)).toEqual([LINE]);
    // The colon-ended forms CP-stm-120 M4 already counted are unchanged.
    expect(forwardedLines(`## SAMS check reports:\n- ${LINE}\n`)).toEqual([LINE]);
    expect(forwardedLines(`SAMS check reports:\n- ${LINE}\n`)).toEqual([LINE]);
  });

  test('confusable lines that mention SAMS check without being its heading forward nothing', () => {
    // Real prose and inline-value lines from the same requests (verbatim), each followed by a report line.
    for (const prose of [
      "Return: each write's disposition and display ID, the cascade you did or left open, and any SAMS check block.",
      'SAMS check reports: none.', 'SAMS check: nothing misled me.', 'No SAMS check lines.',
      '## 2. Correct state-model:1610 (CP-104): SAMS check report',
      '## SAMS check: none', '**SAMS check: sent to state-manager**', 'SAMS check reports', '3. SAMS check reports',
      // Audit S3: a statement that also ends with a colon is still a statement.
      '## SAMS check: none:', '**SAMS check: none:**', '## 3. **SAMS check: none**',
    ]) {
      expect(isForwardHeading(prose)).toBe(false);
      expect(forwardedLines(`${prose}\n- ${LINE}\n`)).toEqual([]);
    }
    for (const heading of ['## SAMS check reports', '## 3. SAMS check reports (forward verbatim)', '**SAMS check reports**', '## SAMS check reports:',
      // Audit S3: a real numbered bold heading (diag-funnel.json), other emphasis, and an entry ID's colon.
      '**6. SAMS check reports, from the implementer:**', '__SAMS check reports__', '*SAMS check reports:*', '**SAMS check reports**:',
      'SAMS check reports for opencode-pr:1737:', '**SAMS check reports:', 'SAMS check:',
      // Re-audit R1: a section number outside the emphasis (29aa72a0 accepted these; 25ff92d5 lost them).
      '## 3. **SAMS check reports**', '## 3. **SAMS check reports:**', '3. SAMS check reports:'])
      expect(isForwardHeading(heading)).toBe(true);
  });
});

describe('item 2: the funnel states what it could not read, by figure and cause', () => {
  test('a session another host store served is unread only for the population SAMS records it in', () => {
    const db = project(), host = hostStore(), forms = ownProjectForms(db), now = Date.now();
    const samsSession = (id: string, agent: string, parent: string | null) =>
      db.query("INSERT INTO sessions (id, started_at, primary_agent, parent_session_id) VALUES (?, datetime('now'), ?, ?)").run(id, agent, parent);
    samsSession('ses_sub', 'partner-gpt', 'ses_dir'); host.query("INSERT INTO session VALUES ('ses_sub', 'ses_dir')").run();
    message(host, 'ses_sub', 'assistant', `Done.\nSAMS check:\n- stale: ${NAME}:3 — says a; now b, per c\n`, now - 5000);
    samsSession('ses_sm', 'state-manager', 'ses_dir'); host.query("INSERT INTO session VALUES ('ses_sm', 'ses_dir')").run();
    message(host, 'ses_sm', 'user', `Request.\n\n## SAMS check reports\n- stale: ${NAME}:3 — says a; now b, per c (from ses_sub / partner-gpt)\n`, now - 1000);
    const read = () => readFunnel({ db, hostDb: host, sinceMs: now - 86400000, ownEntry: ref => ref.startsWith(`${forms.name}:`) });
    expect(read()).toMatchObject({ state: 'complete', written: 1, forwarded: 1, coverage: { host_store: 'read', written: 'complete', forwarded: 'complete' } });
    // A top-level session that is not state-manager writes no block and forwards nothing: its absence changes neither figure.
    samsSession('ses_top', 'principal-opus', null);
    const top = read();
    expect(top).toMatchObject({ state: 'complete', coverage: { written: 'complete', forwarded: 'complete', not_affecting_coverage: { top_level_sessions_not_in_host_store: 1 } } });
    expect(top.reason).toBeUndefined();
    // A child session the host store lacks leaves written partial; forwarded stays complete.
    samsSession('ses_child', 'associate-gpt', 'ses_dir');
    const child = read();
    expect(child).toMatchObject({ state: 'partial', written: 1, coverage: { written: 'partial', forwarded: 'complete', unread: { subagent_sessions_not_in_host_store: 1 } } });
    expect(child.reason).toBe('written: 1 subagent session not in this host store');
    // A state-manager session the host store lacks leaves forwarded partial, counted once (not also as a missing request).
    samsSession('ses_sm2', 'state-manager', 'ses_dir');
    const sm = read();
    expect(sm.coverage).toMatchObject({ forwarded: 'partial', unread: { state_manager_sessions_not_in_host_store: 1, state_manager_requests_not_found: 0 } });
    expect(sm.reason).toBe('written: 1 subagent session not in this host store; forwarded: 1 state-manager session not in this host store');
  });

  test('a subagent without a final message is read with nothing to count; a clipped final message is named', () => {
    const db = project(), host = hostStore(), now = Date.now();
    db.query("INSERT INTO sessions (id, started_at, primary_agent, parent_session_id) VALUES ('ses_quiet', datetime('now'), 'assistant-flash', 'ses_dir')").run();
    host.query("INSERT INTO session VALUES ('ses_quiet', 'ses_dir')").run();
    const quiet = readFunnel({ db, hostDb: host, sinceMs: now - 86400000, ownEntry: () => true });
    expect(quiet).toMatchObject({ state: 'complete', written: 0, coverage: { not_affecting_coverage: { subagent_sessions_without_final_message: 1 } } });
    db.query("INSERT INTO sessions (id, started_at, primary_agent, parent_session_id) VALUES ('ses_long', datetime('now'), 'partner-gpt', 'ses_dir')").run();
    host.query("INSERT INTO session VALUES ('ses_long', 'ses_dir')").run();
    message(host, 'ses_long', 'assistant', `${'x'.repeat(70 * 1024)}\nSAMS check:\n- stale: ${NAME}:3 — says a; now b, per c\n`, now - 1000);
    const long = readFunnel({ db, hostDb: host, sinceMs: now - 86400000, ownEntry: () => true });
    expect(long).toMatchObject({ state: 'partial', written: 1, coverage: { written: 'partial', unread: { final_messages_clipped: 1 } } });
  });

  test('records and messages after the window end stay out (audit S2)', () => {
    const db = project(), host = hostStore(), now = Date.now();
    db.query("INSERT INTO sessions (id, started_at, primary_agent, parent_session_id) VALUES ('ses_sub', datetime('now','-1 hour'), 'partner-gpt', 'ses_dir')").run();
    host.query("INSERT INTO session VALUES ('ses_sub', 'ses_dir')").run();
    message(host, 'ses_sub', 'assistant', `Done.\nSAMS check:\n- stale: ${NAME}:3 — says a; now b, per c\n`, now - 30 * 60000);
    // The session is resumed after the evaluation instant and returns without a block.
    message(host, 'ses_sub', 'assistant', 'Resumed and done.', now - 5 * 60000);
    db.query("INSERT INTO sessions (id, started_at, primary_agent, parent_session_id) VALUES ('ses_new', datetime('now','-2 minutes'), 'associate-gpt', 'ses_dir')").run();
    const at = (untilMs?: number) => readFunnel({ db, hostDb: host, sinceMs: now - 86400000, untilMs, ownEntry: () => true });
    const fixed = at(now - 10 * 60000);
    expect(fixed).toMatchObject({ state: 'complete', written: 1, coverage: { written: 'complete', unread: { subagent_sessions_not_in_host_store: 0 } } });
    expect(fixed.coverage.population).toContain('started in the window');
    // Open-ended, the later return replaces the final message and the newer session (absent from the host) is unread.
    expect(at()).toMatchObject({ state: 'partial', written: 0, coverage: { written: 'partial', unread: { subagent_sessions_not_in_host_store: 1 } } });
  });

  test('without a host store both figures are unknown, never zero', () => {
    const db = project();
    expect(readFunnel({ db, hostDb: null, sinceMs: 0, ownEntry: () => true })).toMatchObject({ state: 'unknown', written: null, forwarded: null,
      coverage: { host_store: 'unavailable', written: 'unknown', forwarded: 'unknown' } });
  });
});

describe('item 3: offer-session writes split at the recorded outcomes', () => {
  /** An offer session whose item outcome is recorded at R, with own-attributed writes at the given offsets from R. */
  async function offerSession(offsetsMs: number[]) {
    const db = project(), host = hostStore();
    db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES ('ses_sm',datetime('now','-2 hours'),'state-manager','ses_dir')").run();
    host.query("INSERT INTO session VALUES ('ses_sm', 'ses_dir')").run();
    const f = await stale(db, id => `The front belongs to ${NAME}:${num(id)}.`);
    sample(db, [[f.unit, 'content', f.owner]]);
    const others: string[] = [];
    for (let i = 0; i < offsetsMs.length; i++) others.push(await create(db, `Entry ${i}.`));
    const a = await update(db, f.unit, { content: row(db, f.unit).content.replace(`${NAME}:${num(f.owner)}`, `${NAME}:${num(f.successor)}`) });
    for (const [i, id] of others.entries()) await update(db, id, { tags: [`write-${i}`] });
    executeFinding(db, { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'Repointed', trigger: 'notice',
      correction: String(a.history_id) } as any, { session_id: 'ses_sm', agent: 'state-manager' });
    const at = parseNotes(db.query<any, [string]>('SELECT notes FROM validation_findings WHERE finding_id = ?').get(f.item)!.notes)!.outcomes.at(-1)!.at;
    const receipt = Date.parse(`${at.replace(' ', 'T')}Z`);
    const text = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    for (const [i, id] of others.entries())
      db.query("UPDATE state_history SET created_at=? WHERE state_entry_id=? AND session_id='ses_sm'").run(text(receipt + offsetsMs[i]), pk(db, id));
    return { db, host, receipt };
  }
  const split = (db: Database, host?: Database) => projectConsole(db, host ? { sessionDb: host } : {}, 7).queue.cost;

  test('later reuse is split from the writes at or before the outcome; the old total stays as the proxy', async () => {
    // Earlier request work (R-20 min), item work (R-1 min), ordinary work after the outcome (R+60 min).
    const { db, host } = await offerSession([-20 * 60000, -60000, 60 * 60000]);
    const cost = split(db, host);
    expect(cost.writes_beyond_item_by_offer_sessions).toBe(3);
    expect(cost.offer_session_writes).toMatchObject({ proxy_total: 3, later_reuse: 1, before_receipt: 2,
      recorded_item_phase: "unknown: at most 2; where an item's work began is not recorded" });
    expect(cost.offer_session_writes.before_receipt_writes.items).toHaveLength(2);
    // The host store does not change the split: nothing in it marks where the item's work began.
    expect(split(db).offer_session_writes).toEqual(cost.offer_session_writes);
  });

  test('a supplemental request during the item cannot hide its write (audit M1)', async () => {
    // A write during the item's work (R-60 s), then a user's supplemental message (R-10 s) before the outcome. A bound
    // taken from the latest user message would start after the write and report an exact zero.
    const { db, host, receipt } = await offerSession([-60000]);
    message(host, 'ses_sm', 'user', 'Request.', receipt - 5 * 60000);
    message(host, 'ses_sm', 'user', 'Also check the v2 port.', receipt - 10000);
    message(host, 'ses_sm', 'user', 'Next request.', receipt + 750);
    expect(split(db, host).offer_session_writes).toMatchObject({ later_reuse: 0, before_receipt: 1,
      recorded_item_phase: "unknown: at most 1; where an item's work began is not recorded" });
  });

  test('a write in the outcome second stays inside the bound; only after the last outcome is the count exactly zero', async () => {
    const same = await offerSession([0]);
    expect(split(same.db).offer_session_writes).toMatchObject({ later_reuse: 0, before_receipt: 1 });
    const later = await offerSession([1000, 60 * 60000]);
    expect(split(later.db).offer_session_writes).toMatchObject({ proxy_total: 2, later_reuse: 2, before_receipt: 0, recorded_item_phase: 0 });
  });
});

describe('item 4: the ownership cue admits remain/remains', () => {
  test('the day-14 recall miss and its kind are admitted; other word forms are not', () => {
    // opencode-pr:1737's sentence (day-14 review §6), the positive control.
    expect(OWNERSHIP_CUE.test('used-capability/data/safety and separate action grants remain (opencode-pr:2109, opencode-pr:1685, opencode-pr:1714, opencode-pr:1106).')).toBe(true);
    expect(OWNERSHIP_CUE.test('Composition acceptance and deployment remain separate under state-model:2101.')).toBe(true);
    for (const other of ['The figure remained stable (x:1).', 'The remaining work is listed in x:1.', 'The remainder is in x:1.'])
      expect(OWNERSHIP_CUE.test(other)).toBe(false);
    // Historical sentences carry the word too. They are admitted, and closed by diagnosis (the cue never closes):
    // the measured history share of the added admissions, 12-14 of 95, is the accepted cost.
    for (const history of ['The v1 architecture remains its bounded source (x:1).', 'That checkpoint remains historical (x:1).', 'It remains a dated record in x:1.'])
      expect(OWNERSHIP_CUE.test(history)).toBe(true);
    // A grounds sentence without the word is still not admitted (CP §3.8's confusable).
    expect(OWNERSHIP_CUE.test('read back state-model:1358 and state-model:1357 before that dependent status')).toBe(false);
  });

  test('a stale pointer whose only cue is remain is offered', async () => {
    const db = project();
    const f = await stale(db, id => `Used-capability and separate action grants remain (${NAME}:${num(id)}).`);
    sample(db, [[f.unit, 'content', f.owner]]);
    expect(buildQueue(db).candidates.map(c => c.id)).toContain(f.item);
    const g = project(), h = await stale(g, id => `Read back ${NAME}:${num(id)} before that dependent status.`);
    sample(g, [[h.unit, 'content', h.owner]]);
    expect(buildQueue(g).candidates.map(c => c.id)).not.toContain(h.item);
  });
});
