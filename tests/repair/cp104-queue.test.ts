/**
 * CP-stm-104 §3.4–§3.5 unit tests: the offer builder — cue admission from the latest sample's pairs, re-validation,
 * per-unit suppression (closures lapsing on head change, routed predecessors suppressing successors), report priority,
 * the harm stop, the absent-field state, the off switch and the snapshot placement.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { writeEntry, supersedeEntry, updateEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { meta } from '../fixtures/cp084.js';
import { executeFinding } from '../../src/repair/findings.js';
import { buildQueue, offerFor, resetOfferCache } from '../../src/repair/queue.js';
import { staleKey, unitRecordId } from '../../src/repair/keys.js';
import { START_FIT_KEY } from '../../src/injection/start-fit.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

const UUID = '10410400-0000-4000-8000-000000000105';
const NAME = 'cp104q';
const ctxFor = (session_id: string, agent_name: string): SessionContext => ({
  session_id, project_path: 'cp104', session_index: 3, session_injected: true, agent_name, entries_created: 0,
  entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-24T12:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});
const AUTHOR = ctxFor('ses_author', 'principal-opus');
const SM = { session_id: 'ses_sm', agent: 'state-manager' };

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { resetOfferCache(db); try { db.close(); } catch { /* closed */ } } });

function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, NAME);
  meta(db, 'project_uuid', UUID); meta(db, 'project_name', NAME);
  return db;
}
async function create(db: Database, content: string, type = 'project_state', extra: Record<string, unknown> = {}): Promise<string> {
  return (await writeEntry(db, { type, skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: `Entry ${content.slice(0, 16)}`,
    content, compact_summary: 'A faithful agent summary of this entry for the tests.', ...extra } as WriteInput, null, AUTHOR)).entry_id;
}
const num = (id: string) => id.slice(id.lastIndexOf(':') + 1);
const version = (db: Database, id: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(id)!.version;
async function supersede(db: Database, id: string, text: string): Promise<string> {
  return (await supersedeEntry(db, { entry_id: id, version: version(db, id), new_content: text, reason: 'Revised' } as any, null, AUTHOR)).new_entry_id as string;
}

/** A start_fit record whose latest sample carries the given pairs (or omits the field when `pairs` is undefined). */
function sample(db: Database, pairs?: Array<[string, 'content' | 'summary', string]>) {
  const day = { day: '2026-10-24', at: '2026-10-24T12:00:00.000Z', session: 'ses_start', notice_key: null, allowance: 25000,
    shortened: { backbone: 0, collaborators: 0, pins: 0 }, entries: { backbone: 0, collaborators: 0, pins: 0 },
    held_tokens: 1000, full_fit_tokens: 1000, over_share: 0, ids: [], ids_total: 0,
    ...(pairs ? { stale_pointers: { total: pairs.length, pairs } } : {}) };
  db.query("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(START_FIT_KEY, JSON.stringify({ version: 1, days: [day] }));
}

async function ownerPointer(db: Database, verb = 'belongs to') {
  const owner = await create(db, 'The relevance front owner, first version.', 'decision');
  const sentence = `The relevance front ${verb} ${NAME}:${num(owner)}.`;
  const unit = await create(db, `${sentence} Other status text stays as it is.`);
  const successor = await supersede(db, owner, 'The relevance front owner, second version.');
  sample(db, [[unit, 'content', owner]]);
  const item = unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit));
  return { owner, unit, successor, sentence, item };
}

describe('CP-stm-104 offer builder', () => {
  test('an ownership-cue redirect in the latest sample is offered with its successor', async () => {
    const db = project();
    const f = await ownerPointer(db);
    const build = buildQueue(db);
    expect(build.sample).toBe('read');
    expect(build.candidates.map(c => c.id)).toEqual([f.item]);
    const offer = offerFor(db, 'ses_a')!;
    expect(offer.item).toBe(f.item);
    expect(offer.notice).toContain('## Item to check');
    expect(offer.notice).toContain(`its current successor is ${NAME}:${num(f.successor)}`);
    expect(offer.notice).toContain(f.sentence);
  });

  test('a redirect without an ownership cue is not admitted', async () => {
    const db = project();
    await ownerPointer(db, 'was read back from');
    expect(buildQueue(db).candidates).toEqual([]);
  });

  test('an older window\'s sample without the field reads as "absent", not an empty queue', async () => {
    const db = project();
    sample(db);
    expect(buildQueue(db)).toMatchObject({ sample: 'absent', candidates: [] });
  });

  test('re-validation: a unit that no longer carries the citation offers nothing', async () => {
    const db = project();
    const f = await ownerPointer(db);
    await updateEntry(db, { entry_id: f.unit, version: version(db, f.unit),
      content_edits: [{ op: 'replace', old_text: `${NAME}:${num(f.owner)}`, new_text: `${NAME}:${num(f.successor)}` }], reason: 'fix' } as any, null, AUTHOR);
    expect(buildQueue(db).candidates).toEqual([]);
  });

  test('a no_change closure suppresses while the head holds and lapses when it moves', async () => {
    const db = project();
    const f = await ownerPointer(db);
    executeFinding(db, { action: 'resolve', item: f.item, outcome: 'no_change', diagnosis: 'historical', reason: 'lineage', trigger: 'notice' }, SM);
    expect(buildQueue(db).candidates).toEqual([]);
    await supersede(db, f.successor, 'The relevance front owner, third version.');
    expect(buildQueue(db).candidates.map(c => c.id)).toEqual([f.item]);
  });

  test('a routed predecessor unit suppresses its successor\'s item', async () => {
    const db = project();
    const f = await ownerPointer(db);
    executeFinding(db, { action: 'resolve', item: f.item, outcome: 'routed', diagnosis: 'content', reason: 'point moved', trigger: 'notice' }, SM);
    const nextUnit = await supersede(db, f.unit, `${f.sentence} Other status text, revised.`);
    sample(db, [[nextUnit, 'content', f.owner]]);
    expect(buildQueue(db).candidates).toEqual([]);
  });

  test('an unsettled report comes before stale pointers', async () => {
    const db = project();
    const f = await ownerPointer(db);
    const target = await create(db, 'Report 70 remains open.');
    const rec = executeFinding(db, { action: 'record', kind: 'stale', entry_id: target, line: 'stale: x — says open; now closed, per y',
      reported_by_agent: 'partner-gpt', reported_by_session: 'ses_x' }, SM);
    const build = buildQueue(db);
    expect(build.candidates.map(c => c.id)).toEqual([rec.finding_id, f.item]);
    expect(build.candidates[0].block).toContain('partner-gpt reported');
  });

  test('two recorded wider offer repairs in 14 days suspend offers', async () => {
    const db = project();
    await ownerPointer(db);
    const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const notes = (h: number) => JSON.stringify({ v: 1, class: 'stale-pointer', evidence: {}, deferrals_total: 0, closures_total: 0,
      outcomes: [{ outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'r', at, session: 's', agent: 'state-manager', origin: 'offer',
        repair: { entry_id: `${NAME}:9${h}`, write: 'wider', history_id: h, observed_revision: 'x', attributed_session: 's', attribution: 'caller' } }] });
    for (const h of [101, 102]) {
      db.query(`INSERT INTO validation_findings (finding_id, finding_type, severity, disposition, detected_at, resolved_at, notes)
        VALUES (?, 'citation_error', 'medium', 'corrected', ?, ?, ?)`).run(`cp104:stale:1:superseded:0000000${h % 10}@${h}`, at, at, notes(h));
    }
    const offer = offerFor(db, 'ses_a')!;
    expect(offer.item).toBeNull();
    expect(offer.notice).toContain('## Repair offers suspended');
  });
});

describe('CP-stm-104 offer placement', () => {
  function handler(db: Database, repair_offers: boolean) {
    meta(db, 'migration_status', 'adopted');
    return new SystemInstructionHandler(db, { ...CONFIG_DEFAULTS, repair_offers } as any);
  }
  test('the item follows the state-manager instructions; repair_offers false removes only the notice', async () => {
    const db = project();
    await ownerPointer(db);
    const on = handler(db, true).getInstructions('state-manager', true, 'ses_sm_on')!;
    expect(on).toContain('## Item to check');
    expect(on.indexOf('## Item to check')).toBeGreaterThan(on.indexOf('Your session ID'));
    const off = handler(db, false).getInstructions('state-manager', true, 'ses_sm_off')!;
    expect(off).not.toContain('## Item to check');
    expect(handler(db, true).getInstructions('partner-opus', true, 'ses_partner') ?? '').not.toContain('## Item to check');
  });
});
