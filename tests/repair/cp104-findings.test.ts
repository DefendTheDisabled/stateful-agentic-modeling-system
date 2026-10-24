/**
 * CP-stm-104 §3.6 / §10 unit tests: sams_finding's typed record — keys, severity, dispositions, idempotence, per-unit
 * closures that lapse when the cited entry's head moves, history-attribution binding (own, caller, director, owner),
 * write width, refusals.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { meta } from '../fixtures/cp084.js';
import { executeFinding, parseNotes, readFinding, type FindingCaller } from '../../src/repair/findings.js';
import { FindingRefusedError } from '../../src/errors.js';
import { citingSentences, digest8, l1Key, normalizeLine, parseItem, splitSentences, staleKey, unitRecordId } from '../../src/repair/keys.js';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';

const UUID = '10410400-0000-4000-8000-000000000104';
const NAME = 'cp104';
const ctxFor = (session_id: string, agent_name: string): SessionContext => ({
  session_id, project_path: 'cp104', session_index: 3, session_injected: true, agent_name, entries_created: 0,
  entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-24T12:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});
const AUTHOR = ctxFor('ses_author', 'principal-opus');
const SM = ctxFor('ses_sm', 'state-manager');
const SM_CALLER: FindingCaller = { session_id: 'ses_sm', agent: 'state-manager' };

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });

function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, NAME);
  meta(db, 'project_uuid', UUID); meta(db, 'project_name', NAME);
  return db;
}
async function create(db: Database, content: string, type = 'project_state', extra: Record<string, unknown> = {}): Promise<string> {
  const out = await writeEntry(db, { type, skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: `Entry ${content.slice(0, 20)}`,
    content, compact_summary: 'A faithful agent summary of this entry for the tests.', ...extra } as WriteInput, null, AUTHOR);
  return out.entry_id;
}
const num = (id: string) => id.slice(id.lastIndexOf(':') + 1);
const version = (db: Database, id: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(id)!.version;
const confidence = (db: Database, id: string) => db.query<{ confidence: number }, [string]>('SELECT confidence FROM state_entries WHERE entry_id = ?').get(id)!.confidence;

/** A unit citing an entry that is then superseded: the stale-pointer fixture. */
async function stalePointer(db: Database, extraSentence = 'The rest of the status is unrelated to that front.') {
  const owner = await create(db, 'The owner entry of the relevance front, first version.', 'decision');
  const sentence = `The relevance front belongs to ${NAME}:${num(owner)}.`;
  const unit = await create(db, `${sentence} ${extraSentence}`);
  const next = await supersedeEntry(db, { entry_id: owner, version: version(db, owner), new_content: 'The owner entry of the relevance front, second version.', reason: 'Revised' } as any, null, AUTHOR);
  const item = unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit));
  return { owner, unit, successor: next.new_entry_id as string, sentence, item };
}

describe('CP-stm-104 keys', () => {
  test('sentence rule, digest and item parsing', () => {
    const text = 'First line.\nThe front belongs to cp104:7; see also cp104:8. Last: per cp104:7 here';
    expect(citingSentences(text, '7', NAME, UUID)).toEqual(['The front belongs to cp104:7;', 'Last: per cp104:7 here']);
    expect(digest8('a  b\n c')).toBe(digest8('a b c'));
    expect(splitSentences('One. Two;\nThree')).toEqual(['One.', 'Two;', 'Three']);
    expect(normalizeLine('- stale: cp104:3 — says x; now y, per z (from ses_1 / partner-gpt)')).toBe('stale: cp104:3 — says x; now y, per z');
    const key = staleKey('7', 'superseded', 'The front belongs to cp104:7;');
    expect(parseItem(`${key}@12`)).toMatchObject({ kind: 'stale', cited: '7', unit: '12', stateClass: 'superseded' });
    expect(parseItem(key)).toBeNull();
    expect(parseItem(l1Key('stale', '3', 'stale: cp104:3 — x'))).toMatchObject({ kind: 'l1', target: '3' });
  });
  test('sams_finding is a write tool, so only state-manager receives it', () => {
    expect(SAMS_WRITE_TOOLS).toContain('sams_finding');
  });
});

describe('CP-stm-104 record', () => {
  test('an unsettled line is recorded open at low severity, deduplicated, and never touches confidence', async () => {
    const db = project();
    const target = await create(db, 'Report 70 remains open until its final copy is frozen.');
    const before = confidence(db, target);
    const args = { action: 'record', kind: 'stale', entry_id: `${NAME}:${num(target)}`, line: `- stale: ${NAME}:${num(target)} — says open; now closed, per commit abc (from ses_x / partner-gpt)`,
      reported_by_agent: 'partner-gpt', reported_by_session: 'ses_x' };
    const first = executeFinding(db, args, SM_CALLER);
    expect(first).toMatchObject({ status: 'recorded', disposition: 'open', latest_outcome: null });
    const row = readFinding(db, first.finding_id)!;
    expect(row).toMatchObject({ severity: 'low', finding_type: 'other', disposition: 'open' });
    expect(parseNotes(row.notes)).toMatchObject({ v: 1, class: 'reported', outcomes: [] });
    expect(executeFinding(db, args, SM_CALLER).status).toBe('unchanged');
    expect(confidence(db, target)).toBe(before);
  });

  test('a request repair binds to the calling session\'s own write', async () => {
    const db = project();
    const target = await create(db, 'Report 70 remains open until its final copy is frozen. Other facts stand.');
    await updateEntry(db, { entry_id: target, version: version(db, target),
      content_edits: [{ op: 'replace', old_text: 'remains open until its final copy is frozen', new_text: 'closed on October 23' }], reason: 'Request' } as any, null, SM);
    const out = executeFinding(db, { action: 'record', kind: 'stale', entry_id: target, line: 'stale: x — says open; now closed, per y',
      reported_by_agent: 'partner-gpt', reported_by_session: 'ses_x', outcome: 'repaired', diagnosis: 'content', reason: 'corrected per the commit' }, SM_CALLER);
    expect(out).toMatchObject({ disposition: 'corrected', latest_outcome: 'repaired' });
    expect(out.repair).toMatchObject({ attribution: 'own', attributed_session: 'ses_sm' });
    expect(readFinding(db, out.finding_id)).toMatchObject({ severity: 'medium', finding_type: 'factual_error' });
  });

  test('a repaired settlement with no qualifying write is refused, and a foreign entry is refused', async () => {
    const db = project();
    const target = await create(db, 'Something that is still the same.');
    const base = { action: 'record', kind: 'stale', line: 'stale: x — y', reported_by_agent: 'a', reported_by_session: 's' };
    expect(() => executeFinding(db, { ...base, entry_id: target, outcome: 'repaired', diagnosis: 'content', reason: 'r' }, SM_CALLER)).toThrow(FindingRefusedError);
    expect(() => executeFinding(db, { ...base, entry_id: 'other-project:5' }, SM_CALLER)).toThrow(/another project/);
    expect(readFinding(db, l1Key('stale', num(target), 'stale: x — y'))).toBeNull();
  });
});

describe('CP-stm-104 resolve: stale pointers', () => {
  test('no_change closes the unit only while the cited head is unchanged', async () => {
    const db = project();
    const f = await stalePointer(db);
    const closed = executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'records lineage', trigger: 'notice' }, SM_CALLER);
    expect(closed).toMatchObject({ status: 'recorded', disposition: 'rejected' });
    expect(parseNotes(readFinding(db, f.item)!.notes)!.outcomes[0].head_at_closure).toBe(f.successor);
    expect(readFinding(db, f.item)).toMatchObject({ severity: 'medium', finding_type: 'citation_error' });
    // Same head: the closure holds and a repeat returns it.
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'again', trigger: 'notice' }, SM_CALLER).status).toBe('unchanged');
    // The head moves: a new judgment appends with the new head.
    const third = await supersedeEntry(db, { entry_id: f.successor, version: version(db, f.successor), new_content: 'Third version of the owner.', reason: 'Revised' } as any, null, AUTHOR);
    const again = executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'still lineage', trigger: 'notice' }, SM_CALLER);
    expect(again.status).toBe('appended');
    expect(parseNotes(readFinding(db, f.item)!.notes)!.outcomes.at(-1)!.head_at_closure).toBe(third.new_entry_id);
  });

  test('an offer repair binds to the session\'s own span edit', async () => {
    const db = project();
    const f = await stalePointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit),
      content_edits: [{ op: 'replace', old_text: `${NAME}:${num(f.owner)}`, new_text: `${NAME}:${num(f.successor)}` }], reason: 'repoint' } as any, null, SM);
    const out = executeFinding(db, { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'repointed', trigger: 'notice' }, SM_CALLER);
    expect(out).toMatchObject({ disposition: 'corrected', latest_outcome: 'repaired' });
    expect(out.repair).toMatchObject({ write: 'span', attribution: 'own' });
    // Event idempotence: the same receipt again returns the recorded outcome.
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'again', trigger: 'notice' }, SM_CALLER).status).toBe('unchanged');
  });

  test('an edit that also changes another sentence is wider', async () => {
    const db = project();
    const f = await stalePointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), content_edits: [
      { op: 'replace', old_text: `${NAME}:${num(f.owner)}`, new_text: `${NAME}:${num(f.successor)}` },
      { op: 'replace', old_text: 'is unrelated to that front', new_text: 'was rewritten while here' },
    ], reason: 'repoint' } as any, null, SM);
    const out = executeFinding(db, { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'r', trigger: 'notice' }, SM_CALLER);
    expect(out.repair!.write).toBe('wider');
  });

  test('an offer repair that kept the caller\'s attribution is recorded as caller-attributed, with a note', async () => {
    const db = project();
    const f = await stalePointer(db);
    db.query("INSERT INTO sessions (id, started_at) VALUES ('ses_sm', datetime('now', '-1 minute'))").run();
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit), on_behalf_of_session_id: 'ses_director', on_behalf_of_actor_id: 'principal-opus',
      content_edits: [{ op: 'replace', old_text: `${NAME}:${num(f.owner)}`, new_text: `${NAME}:${num(f.successor)}` }], reason: 'repoint' } as any, null, SM);
    const args = { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'r', trigger: 'notice' };
    // Without the host's parent session the exception cannot be bound (audit F3): only own writes qualify.
    expect(() => executeFinding(db, args, SM_CALLER)).toThrow(/no write by this session/);
    const out = executeFinding(db, args, { ...SM_CALLER, director_session: 'ses_director' });
    expect(out.repair).toMatchObject({ attribution: 'caller', attributed_session: 'ses_director' });
    expect(out.note).toContain('on_behalf_of');
  });

  test('routed admits only owner completions, from any session', async () => {
    const db = project();
    const f = await stalePointer(db);
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'routed', diagnosis: 'content', reason: 'the point moved', trigger: 'notice' }, SM_CALLER).disposition).toBe('deferred');
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'x', trigger: 'notice' }, SM_CALLER).status).toBe('unchanged');
    const owner = ctxFor('ses_owner', 'partner-opus');
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit),
      content_edits: [{ op: 'replace', old_text: `belongs to ${NAME}:${num(f.owner)}`, new_text: 'belongs to the relevance owner' }], reason: 'owner fix' } as any, null, owner);
    const done = executeFinding(db, { action: 'resolve', item: f.item, outcome: 'owner_repaired', reason: 'owner fixed it' }, { session_id: 'ses_sm2', agent: 'state-manager' });
    expect(done).toMatchObject({ disposition: 'corrected', latest_outcome: 'owner_repaired' });
    expect(done.repair).toMatchObject({ attributed_session: 'ses_owner' });
  });

  test('a same-session deferral during its cool-down is a retry; disallowed pairs are refused', async () => {
    const db = project();
    const f = await stalePointer(db);
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'deferred', reason: 'later', trigger: 'notice' }, SM_CALLER).status).toBe('recorded');
    expect(executeFinding(db, { action: 'resolve', item: f.item, outcome: 'deferred', reason: 'later again', trigger: 'notice' }, SM_CALLER).status).toBe('unchanged');
    expect(() => executeFinding(db, { action: 'resolve', item: f.item, outcome: 'repaired', diagnosis: 'content', reason: 'x', trigger: 'notice' }, SM_CALLER)).toThrow(/not allowed/);
    expect(() => executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'x' }, SM_CALLER)).toThrow(/trigger/);
  });
});
