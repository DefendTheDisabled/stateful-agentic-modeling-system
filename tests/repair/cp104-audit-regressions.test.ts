/**
 * CP-stm-104 regression tests for the code audit's findings (relay 2026-10-24T15-24_review_cp-stm-104-implementation.md):
 * each test reproduces the auditor's probe and asserts the corrected behaviour.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { meta } from '../fixtures/cp084.js';
import { executeFinding, parseNotes, readFinding, readWrites, revisionAfter, type FindingCaller } from '../../src/repair/findings.js';
import { buildQueue, resetOfferCache } from '../../src/repair/queue.js';
import { l1Key, staleKey, unitRecordId } from '../../src/repair/keys.js';
import { START_FIT_KEY, recordStartFit, parseStartFit, type StartFitSample } from '../../src/injection/start-fit.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { verifyRepair } from '../../src/console/verify.js';
import { projectConsole } from '../../src/console/console.js';
import { readFunnel, writtenLines, FUNNEL_MAX_MESSAGE_BYTES } from '../../src/console/funnel.js';
import { getConsole } from '../../src/read/status.js';
import { ownProjectForms } from '../../src/core/citations.js';

const UUID = '10410400-0000-4000-8000-000000000106';
const NAME = 'cp104a';
const ctxFor = (session_id: string, agent_name: string): SessionContext => ({
  session_id, project_path: 'cp104', session_index: 3, session_injected: true, agent_name, entries_created: 0,
  entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-24T12:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});
const AUTHOR = ctxFor('ses_author', 'principal-opus');
const SM = ctxFor('ses_sm', 'state-manager');
const SM_CALLER: FindingCaller = { session_id: 'ses_sm', agent: 'state-manager', director_session: 'ses_director' };

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { resetOfferCache(db); try { db.close(); } catch { /* closed */ } } });

function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, NAME);
  meta(db, 'project_uuid', UUID); meta(db, 'project_name', NAME);
  db.query("INSERT OR REPLACE INTO sessions (id, started_at) VALUES ('ses_sm', datetime('now', '-1 minute'))").run();
  return db;
}
async function create(db: Database, content: string, type = 'project_state', extra: Record<string, unknown> = {}): Promise<string> {
  return (await writeEntry(db, { type, skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: `Entry ${content.slice(0, 16)}`,
    content, compact_summary: 'A faithful agent summary of this entry for the tests.', ...extra } as WriteInput, null, AUTHOR)).entry_id;
}
const num = (id: string) => id.slice(id.lastIndexOf(':') + 1);
const version = (db: Database, id: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(id)!.version;
const pk = (db: Database, id: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(id)!.id;
async function supersede(db: Database, id: string, text: string): Promise<string> {
  return (await supersedeEntry(db, { entry_id: id, version: version(db, id), new_content: text, reason: 'Revised' } as any, null, AUTHOR)).new_entry_id as string;
}
const repoint = (from: string, to: string) => [{ op: 'replace', old_text: `${NAME}:${num(from)}`, new_text: `${NAME}:${num(to)}` }];

async function stalePointer(db: Database, extra = 'Other status text stays as it is.') {
  const owner = await create(db, 'The relevance front owner, first version.', 'decision');
  const sentence = `The relevance front belongs to ${NAME}:${num(owner)}.`;
  const unit = await create(db, `${sentence} ${extra}`);
  const successor = await supersede(db, owner, 'The relevance front owner, second version.');
  return { owner, unit, successor, sentence, item: unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit)) };
}
const resolve = (item: string, extra: Record<string, unknown> = {}) =>
  ({ action: 'resolve', item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'repointed', trigger: 'notice', ...extra });

function day(dayText: string, at: string, pairs: Array<[string, 'content' | 'summary', string]> | null): StartFitSample {
  return { day: dayText, at, session: `ses_${dayText}`, notice_key: null, allowance: 25000,
    shortened: { backbone: 0, collaborators: 0, pins: 0 }, entries: { backbone: 0, collaborators: 0, pins: 0 },
    held_tokens: 1000, full_fit_tokens: 1000, over_share: 0, ids: [], ids_total: 0,
    ...(pairs ? { stale_pointers: { total: pairs.length, pairs } } : {}) } as StartFitSample;
}
function storeDays(db: Database, days: StartFitSample[]) {
  db.query("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(START_FIT_KEY, JSON.stringify({ version: 1, days }));
}

describe('audit F1: the latest sample is the newest', () => {
  test('an older sample does not replace the newest one in the builder', async () => {
    const db = project();
    const a = await stalePointer(db);
    const b = await stalePointer(db, 'A second unit with its own text.');
    const today = new Date().toISOString().slice(0, 10);
    // Newest first, as recordStartFit keeps them: today names unit b, yesterday names unit a.
    storeDays(db, [day(today, new Date().toISOString(), [[b.unit, 'content', b.owner]]), day('2026-10-01', '2026-10-01T12:00:00.000Z', [[a.unit, 'content', a.owner]])]);
    expect(buildQueue(db).candidates.map(c => c.id)).toEqual([b.item]);
  });
});

describe('audit F2: ineligible report targets do not hold the allowance', () => {
  test('ten reports on retired entries and one on a current entry: the current one is offered', async () => {
    const db = project();
    for (let i = 0; i < 10; i++) {
      const t = await create(db, `Retired target number ${i} with some text.`);
      executeFinding(db, { action: 'record', kind: 'stale', entry_id: t, line: `stale: ${NAME}:${num(t)} - says x; now y, per z`, reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
      await supersede(db, t, `Retired target number ${i}, replaced.`);
    }
    const live = await create(db, 'The current target of the eleventh report.');
    const rec = executeFinding(db, { action: 'record', kind: 'stale', entry_id: live, line: `stale: ${NAME}:${num(live)} - says x; now y, per z`, reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
    const build = buildQueue(db);
    expect(build.candidates.map(c => c.id)).toEqual([rec.finding_id]);
    expect(build.clipped.reports).toBe(0);
  });
});

describe('audit F3: correction selects only among authorized writes', () => {
  test('another session\'s earlier write cannot be bound by naming its receipt', async () => {
    const db = project();
    const f = await stalePointer(db);
    const other = await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: repoint(f.owner, f.successor), reason: 'other' } as any, null, ctxFor('ses_other_sm', 'state-manager'));
    expect(() => executeFinding(db, resolve(f.item), SM_CALLER)).toThrow(/no write by this session/);
    expect(() => executeFinding(db, resolve(f.item, { correction: String(other.history_id) }), SM_CALLER)).toThrow(/no write this item accepts/);
  });
  test('a pass does not accept a stranger\'s write', async () => {
    const db = project();
    const f = await stalePointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: repoint(f.owner, f.successor), reason: 'stranger',
      on_behalf_of_session_id: 'ses_stranger', on_behalf_of_actor_id: 'principal-stranger' } as any, null, SM);
    expect(() => executeFinding(db, resolve(f.item, { trigger: 'request' }), SM_CALLER)).toThrow(/no write by this session or its director/);
    // The host's director is accepted.
    const g = await stalePointer(db, 'Another unit for the director case.');
    await updateEntry(db, { entry_id: g.unit, version: version(db, g.unit), content_edits: repoint(g.owner, g.successor), reason: 'director',
      on_behalf_of_session_id: 'ses_director', on_behalf_of_actor_id: 'principal-opus' } as any, null, SM);
    expect(executeFinding(db, resolve(g.item, { trigger: 'request' }), SM_CALLER).repair).toMatchObject({ attribution: 'director' });
  });
});

describe('audit F4: write boundaries and receipts', () => {
  test('two updates in one second by one session stay two writes; the named receipt binds; the revision is that write\'s', async () => {
    const db = project();
    const f = await stalePointer(db);
    const first = await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: repoint(f.owner, f.successor), reason: 'one' } as any, null, SM);
    const afterFirst = db.query<{ content: string; epistemic_status: string; invalid_at: string | null }, [string]>('SELECT content, epistemic_status, invalid_at FROM state_entries WHERE entry_id = ?').get(f.unit)!;
    const second = await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit),
      content_edits: [{ op: 'replace', old_text: 'stays as it is', new_text: 'was later edited' }], reason: 'two' } as any, null, SM);
    // Pin both writes to one second.
    db.query('UPDATE state_history SET created_at = (SELECT MIN(created_at) FROM state_history WHERE state_entry_id = ?) WHERE state_entry_id = ?').run(pk(db, f.unit), pk(db, f.unit));
    const writes = readWrites(db, pk(db, f.unit), null).filter(w => !w.creation);
    expect(writes.map(w => w.history_id)).toEqual([first.history_id, second.history_id]);
    const out = executeFinding(db, resolve(f.item, { correction: String(first.history_id) }), SM_CALLER);
    expect(out.repair!.history_id).toBe(first.history_id);
    expect(out.repair!.observed_revision).toBe(computeObservedRevision(afterFirst.content, afterFirst.epistemic_status, afterFirst.invalid_at));
    expect(revisionAfter(db, pk(db, f.unit), writes[1].seq_end)).not.toBe(out.repair!.observed_revision);
  });
});

describe('audit F5: a repair removes or repoints the stale citation', () => {
  test('a rewording that keeps the citation is not a repair', async () => {
    const db = project();
    const f = await stalePointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: [{ op: 'replace', old_text: 'The relevance front belongs', new_text: 'This relevance front belongs' }], reason: 'reword' } as any, null, SM);
    expect(() => executeFinding(db, resolve(f.item), SM_CALLER)).toThrow(/no write by this session/);
  });
  test('an entry that never carried the keyed sentence cannot be recorded as repairing it', async () => {
    const db = project();
    const owner = await create(db, 'An owner entry, first version.', 'decision');
    const successor = await supersede(db, owner, 'An owner entry, second version.');
    const unit = await create(db, `The front belongs to ${NAME}:${num(successor)}.`);
    const invented = unitRecordId(staleKey(num(owner), 'superseded', `The front belongs to ${NAME}:${num(owner)}.`), num(unit));
    expect(() => executeFinding(db, resolve(invented), SM_CALLER)).toThrow(/no write by this session/);
  });
});

describe('audit F6: width is measured against the item\'s own sentence', () => {
  test('replacing a second sentence that cites the same owner is wider', async () => {
    const db = project();
    const owner = await create(db, 'The owner, first version.', 'decision');
    const s1 = `The relevance front belongs to ${NAME}:${num(owner)}.`;
    const unit = await create(db, `${s1} Its budget is set per ${NAME}:${num(owner)} as of today.`);
    const successor = await supersede(db, owner, 'The owner, second version.');
    await updateEntry(db, { entry_id: unit, version: version(db, unit), content_edits: [
      { op: 'replace', old_text: `belongs to ${NAME}:${num(owner)}`, new_text: `belongs to ${NAME}:${num(successor)}` },
      { op: 'replace', old_text: `Its budget is set per ${NAME}:${num(owner)} as of today.`, new_text: 'An unrelated claim now.' },
    ], reason: 'two' } as any, null, SM);
    const out = executeFinding(db, resolve(unitRecordId(staleKey(num(owner), 'superseded', s1), num(unit))), SM_CALLER);
    expect(out.repair!.write).toBe('wider');
  });
});

describe('audit F7: a summary-only pointer repair can be recorded first time', () => {
  test('offer → summary update → first resolve', async () => {
    const db = project();
    const owner = await create(db, 'The owner, first version.', 'decision');
    const sentence = `The front belongs to ${NAME}:${num(owner)}.`;
    const unit = await create(db, `A long status body that does not cite the owner at all, ${'with many words '.repeat(30)}end.`, 'project_state',
      { compact_summary: `${sentence} The rest of the summary stands as written.` });
    const successor = await supersede(db, owner, 'The owner, second version.');
    await updateEntry(db, { entry_id: unit, version: version(db, unit), compact_summary: `The front belongs to ${NAME}:${num(successor)}. The rest of the summary stands as written.`, reason: 'summary' } as any, null, SM);
    const item = unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit));
    const out = executeFinding(db, resolve(item), SM_CALLER);
    expect(out.repair!.write).toBe('span'); // v0.9: a summary-only repoint is a span, like a content repoint
    expect(parseNotes(readFinding(db, item)!.notes)!.evidence.field).toBe('summary');
  });
});

describe('audit F8: reported lines resolved in a request, bounded by detection', () => {
  test('record unsettled, correct, then resolve repaired/content in the same request', async () => {
    const db = project();
    const t = await create(db, 'Report 70 remains open. Other facts stand.');
    const rec = executeFinding(db, { action: 'record', kind: 'stale', entry_id: t, line: 'stale: x - says open; now closed, per y', reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
    await updateEntry(db, { entry_id: t, version: version(db, t), content_edits: [{ op: 'replace', old_text: 'remains open', new_text: 'closed on October 23' }], reason: 'fix' } as any, null, SM);
    const out = executeFinding(db, { action: 'resolve', item: rec.finding_id, outcome: 'repaired', diagnosis: 'content', reason: 'fixed', trigger: 'request' }, SM_CALLER);
    expect(out.latest_outcome).toBe('repaired');
    expect(parseNotes(readFinding(db, rec.finding_id)!.notes)!.outcomes.at(-1)!.origin).toBe('request');
  });
  test('a later session cannot bind a write made before the report was detected', async () => {
    const db = project();
    const t = await create(db, 'A title-matching entry about something.', 'decision');
    await updateEntry(db, { entry_id: t, version: version(db, t), tags: ['early'], reason: 'tags' } as any, null, ctxFor('ses_sm2', 'state-manager'));
    db.query("UPDATE state_history SET created_at = datetime('now', '-1 day') WHERE field_changed = 'tags'").run();
    const rec = executeFinding(db, { action: 'record', kind: 'unfindable', entry_id: t, line: 'unfindable: x - searched "q"; reached it via a file', reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
    expect(() => executeFinding(db, { action: 'resolve', item: rec.finding_id, outcome: 'repaired', diagnosis: 'matching', reason: 'tags', trigger: 'notice' },
      { session_id: 'ses_sm2', agent: 'state-manager' })).toThrow(/no write by this session/);
  });
});

describe('audit F9: byte limits and the first record\'s cap', () => {
  test('a line over 2 KB in UTF-8 bytes is refused; an oversized forwarded_by is refused', async () => {
    const db = project();
    const t = await create(db, 'Some entry.');
    const line = `stale: ${'é'.repeat(1100)}`; // under 2,048 characters, over 2,048 bytes
    expect(() => executeFinding(db, { action: 'record', kind: 'stale', entry_id: t, line, reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER)).toThrow(/longer than 2048 bytes/);
    expect(() => executeFinding(db, { action: 'record', kind: 'stale', entry_id: t, line: 'stale: x', reported_by_agent: 'a', reported_by_session: 's',
      forwarded_by: 'x'.repeat(9000) }, SM_CALLER)).toThrow(/forwarded_by is longer/);
  });
});

describe('audit F10: delivery verification', () => {
  test('delivery counts from the correcting write, not the recording time; another project\'s ID is not delivery', async () => {
    const db = project();
    const f = await stalePointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: repoint(f.owner, f.successor), reason: 'fix' } as any, null, SM);
    const out = executeFinding(db, resolve(f.item), SM_CALLER);
    const unitPk = pk(db, f.unit);
    // The outcome is recorded ten seconds after the edit; a confirmed start with the corrected revision falls between.
    const row = readFinding(db, f.item)!;
    const later = db.query<{ t: string }, []>("SELECT datetime('now', '+10 seconds') AS t").get()!.t;
    const moved = parseNotes(row.notes)!;
    moved.outcomes.at(-1)!.at = later;
    db.query('UPDATE validation_findings SET notes = ? WHERE id = ?').run(JSON.stringify(moved), row.id);
    db.query(`INSERT INTO injection_log (session_id, state_entry_id, content_hash, injected_at, injection_type, message_position, still_in_context, observed_revision, carrier_saved)
      VALUES ('ses_later', ?, 'h', datetime('now', '+5 seconds'), 'initial', 0, 1, ?, 1)`).run(unitPk, out.repair!.observed_revision);
    const notes = parseNotes(readFinding(db, f.item)!.notes)!;
    const forms = ownProjectForms(db);
    expect(verifyRepair({ db, forms, nowMs: Date.now() }, f.item, notes, notes.outcomes.at(-1)!)).toBe('delivered');
  });
  test('one correction settling two records is verified once', async () => {
    const db = project();
    const t = await create(db, 'An entry hard to find.', 'decision');
    const a = executeFinding(db, { action: 'record', kind: 'unfindable', entry_id: t, line: 'unfindable: x - searched "a"; reached it via a file', reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
    const b = executeFinding(db, { action: 'record', kind: 'unfindable', entry_id: t, line: 'unfindable: x - searched "b"; reached it via a file', reported_by_agent: 'b', reported_by_session: 's2' }, SM_CALLER);
    await updateEntry(db, { entry_id: t, version: version(db, t), tags: ['findable'], reason: 'tags' } as any, null, SM);
    for (const id of [a.finding_id, b.finding_id]) executeFinding(db, { action: 'resolve', item: id, outcome: 'repaired', diagnosis: 'matching', reason: 'tags', trigger: 'request' }, SM_CALLER);
    const body = projectConsole(db, { sessionDb: null, repairOffers: true }, 7);
    const v = body.queue.outcomes.verification;
    expect(Object.values(v).reduce((x, y) => x + y, 0)).toBe(1);
    expect(body.queue.outcomes.by_outcome.repaired).toBe(2);
  });
});

describe('audit F11: host reads are bounded', () => {
  test('a 450 KB final message reaches JavaScript clipped to the byte bound, block kept', () => {
    const db = project();
    const host = new Database(':memory:');
    open.push(host);
    host.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);`);
    db.query("INSERT INTO sessions (id, started_at, primary_agent) VALUES ('ses_sub', datetime('now'), 'partner-opus')").run();
    host.query("INSERT INTO session VALUES ('ses_sub', 'ses_parent')").run();
    host.query(`INSERT INTO message VALUES ('m1', 'ses_sub', ?, '{"role":"assistant"}')`).run(Date.now());
    const big = 'ü'.repeat(150_000);
    host.query(`INSERT INTO part VALUES ('p1', 'm1', ?)`).run(JSON.stringify({ type: 'text', text: big }));
    host.query(`INSERT INTO part VALUES ('p2', 'm1', ?)`).run(JSON.stringify({ type: 'text', text: 'Done.\n\nSAMS check:\n- stale: cp104a:1 - says a; now b, per c' }));
    const funnel = readFunnel({ db, hostDb: host, sinceMs: Date.now() - 86400000, ownEntry: () => true });
    expect(funnel.state).toBe('partial');
    expect(funnel.written).toBe(1);
    expect(FUNNEL_MAX_MESSAGE_BYTES).toBe(65536);
  });
});

describe('audit F12: the whole console honours the budget', () => {
  test('twenty selectors at an 8 KB budget fit', async () => {
    const db = project();
    const report = await getConsole({ readDb: db, db, federationDb: null, resolvedConfig: { read_output_max_bytes: 8192 } } as any,
      { console_days: 7, projects: Array.from({ length: 20 }, (_, i) => i % 2 ? NAME : `missing-project-${i}-${'x'.repeat(200)}`) });
    expect(Buffer.byteLength(JSON.stringify(report), 'utf8')).toBeLessThanOrEqual(8192);
  });
});

describe('audit F13: a malformed optional field does not block Start-fit sampling', () => {
  test('held_cited_not_current: null, then a good sample is recorded', () => {
    const db = project();
    const today = new Date().toISOString().slice(0, 10);
    const bad = { ...day(today, new Date().toISOString(), null), held_cited_not_current: null } as unknown as StartFitSample;
    storeDays(db, [bad]);
    expect(parseStartFit(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(START_FIT_KEY)!.value).state).toBe('ok');
    const good = { ...day(today, new Date().toISOString(), null), held_tokens: 2000, held_cited_not_current: { citations: 1, entries: 1, by_state: { superseded: 1 }, checked: true } };
    expect(() => recordStartFit(db, good as StartFitSample)).not.toThrow();
  });
});

describe('audit F14: an owner completion retry returns the recorded outcome', () => {
  test('route, complete, retry the same receipt', async () => {
    const db = project();
    const f = await stalePointer(db);
    executeFinding(db, { action: 'resolve', item: f.item, outcome: 'routed', diagnosis: 'content', reason: 'moved', trigger: 'notice' }, SM_CALLER);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit),
      content_edits: [{ op: 'replace', old_text: `belongs to ${NAME}:${num(f.owner)}`, new_text: 'belongs to the relevance owner' }], reason: 'owner' } as any, null, ctxFor('ses_owner', 'partner-opus'));
    const other: FindingCaller = { session_id: 'ses_sm2', agent: 'state-manager' };
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'owner_repaired', reason: 'done' }, other).latest_outcome).toBe('owner_repaired');
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'owner_repaired', reason: 'again' }, other).status).toBe('unchanged');
  });
});

describe('audit F15: only a block that ends the message is written', () => {
  test('an example followed by prose does not count', () => {
    expect(writtenLines('Example:\nSAMS check:\n- stale: cp104a:1 - says a; now b, per c\n\nThat is how it looks.').lines).toEqual([]);
    expect(writtenLines('Done.\nSAMS check:\n- stale: cp104a:1 - says a; now b, per c\n').lines.length).toBe(1);
  });
  test('without a host store the funnel counts are unknown, not zero', () => {
    const db = project();
    const funnel = readFunnel({ db, hostDb: null, sinceMs: 0, ownEntry: () => true });
    expect(funnel).toMatchObject({ state: 'unknown', written: null, forwarded: null });
  });
});

describe('audit F17: the candidate\'s own row is read exactly', () => {
  test('an own deferral behind 40 newer rows of other units still suppresses the item', async () => {
    const db = project();
    const f = await stalePointer(db);
    storeDays(db, [day(new Date().toISOString().slice(0, 10), new Date().toISOString(), [[f.unit, 'content', f.owner]])]);
    executeFinding(db, { action: 'resolve', item: f.item, outcome: 'deferred', reason: 'later', trigger: 'notice' }, SM_CALLER);
    const key = f.item.slice(0, f.item.lastIndexOf('@'));
    const notes = JSON.stringify({ v: 1, class: 'stale-pointer', evidence: {}, outcomes: [], deferrals_total: 0, closures_total: 0 });
    for (let i = 0; i < 40; i++) db.query(`INSERT INTO validation_findings (finding_id, finding_type, severity, disposition, notes) VALUES (?, 'other', 'low', 'open', ?)`).run(`${key}@${900 + i}`, notes);
    const build = buildQueue(db);
    expect(build.candidates).toEqual([]);
    expect(build.unknown.key_cap ?? 0).toBe(0);
  });
});
