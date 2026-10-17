/** CP-stm-088 round 3: the start-fit record (A1), its pattern (A2), the Start fit notice (B1) and sams_status (D1). */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import type { ConfiguredRoster, InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { fixture, federationFixture, seed as seedRemote, meta, OTHER } from '../fixtures/cp084.js';
import { getContext } from '../../src/injection/pipeline.js';
import { getStatus } from '../../src/read/status.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import {
  START_FIT_KEY, START_FIT_DAYS, START_FIT_MAX_IDS, START_FIT_ASSESSMENT, nextStartFit, observeStartFit, parseStartFit,
  startFitPattern, formatStartFitNotice, startFitStatus, conditionTag, parseConditionTag, covers, readStartFitAssessments,
  startFitNoticeDue, recordStartFit, type StartFitSample, type StartFitRecord, type ParsedStartFit,
} from '../../src/injection/start-fit.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';

const T = '2026-10-14T12:00:00.000Z';
const known: ConfiguredRoster = { status: 'known', agents: [] };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: Partial<{ type: string; section: string; content: string; summary: string; priority: string;
  subject: string; subjectType: string | null; created: string; invalid: string; tags: string[]; status: string }> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    injection_priority,subject_type,subject_id,created_at,modified_at,invalid_at,tags,epistemic_status,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent')`).run(
    `p:${n}`, options.type ?? 'observation', options.section ?? null, `Title ${n}`, options.content ?? `Body ${n}`,
    options.summary ?? `Summary ${n}`, JSON.stringify({ compact_summary_source: 'agent_generated' }),
    options.priority ?? 'SEARCH_AVAILABLE', options.subjectType === undefined ? (options.subject ? 'concept' : null) : options.subjectType,
    options.subject ?? null, options.created ?? '2026-10-01 00:00:00', '2026-10-13 00:00:00', options.invalid ?? null,
    JSON.stringify(options.tags ?? []), options.status ?? 'asserted').lastInsertRowid);
}
/** Three long pinned working models: at a small allowance the backbone gives way, at a large one everything fits. */
function backbone(status = true): void {
  if (status) seed(1, { type: 'project_state', section: 'project-status', content: 'Status body.' });
  for (const n of [2, 3, 4]) seed(n, { type: 'working_model', priority: 'ALWAYS_LOADED', content: `Model ${n}. ${'x'.repeat(2400)}` });
}
async function start(budget: number, options: { roster?: ConfiguredRoster | null; session?: string } = {}): Promise<InjectionState> {
  const composition = options.roster === null ? undefined : { roster: options.roster ?? known };
  return getContext(db, { session_id: options.session ?? 's', max_tokens: budget }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: 0 }, undefined, composition);
}
const raw = () => db.query<{ value: string; modified_at: string }, [string]>('SELECT value, modified_at FROM project_meta WHERE key = ?').get(START_FIT_KEY);
const stored = (): StartFitRecord | null => { const parsed = parseStartFit(raw()?.value); return parsed.state === 'ok' ? parsed.record : null; };
const rows = () => db.query<{ n: number }, []>("SELECT COUNT(*) n FROM injection_log WHERE injection_type = 'initial'").get()!.n;
const ok = (record: StartFitRecord | null): ParsedStartFit => record ? { state: 'ok', record } : { state: 'none' };
function sample(day: string, shortened: Partial<StartFitSample['shortened']> = {}, extra: Partial<StartFitSample> = {}): StartFitSample {
  return { day, at: `${day}T09:00:00.000Z`, session: 's', notice_key: null, allowance: 25000,
    shortened: { backbone: 0, collaborators: 0, pins: 0, ...shortened }, entries: { backbone: 6, collaborators: 13, pins: 12 },
    held_tokens: 24800, full_fit_tokens: 41000, over_share: 0, ids: [], ids_total: 0, ...extra };
}
const chain = (...samples: StartFitSample[]) => samples.reduce<StartFitRecord | null>((record, s) => nextStartFit(ok(record), s) ?? record, null);

describe('CP-stm-088 r3 A1 - the fit record and when a start writes it', () => {
  test('a misfitting plugin start samples its day: selection, allowance, sizes, counts and the complete shortened IDs', async () => {
    backbone();
    const state = await start(1500);
    const record = stored()!;
    expect(record.days).toHaveLength(1);
    const day = record.days[0];
    expect(day).toMatchObject({ day: '2026-10-14', at: T, session: 's', notice_key: null, allowance: 1500 });
    expect(day.shortened.backbone).toBeGreaterThan(0);
    expect(day.entries.backbone).toBe(3);
    expect(day.ids).toEqual(state.snapshot!.backbone.filter(rep => rep.kind === 'summary').map(rep => rep.kind === 'summary' ? rep.entry.entry_id : ''));
    expect(day.ids_total).toBe(day.ids.length);
    expect(day.held_tokens).toBe(state.metadata.held_model_tokens!);
    expect(day.full_fit_tokens).toBeGreaterThan(day.held_tokens);
    expect(observeStartFit(state, T, 's', null)).toEqual(day);
  });

  test('an equivalent later start the same day writes nothing; a later start that fits replaces the day', async () => {
    backbone();
    await start(1500);
    const before = raw()!;
    setSystemTime(new Date('2026-10-14T13:00:00.000Z'));
    await start(1500, { session: 's2' });
    expect(raw()).toEqual(before);
    await start(100000, { session: 's3' });
    const record = stored()!;
    expect(record.days).toHaveLength(1);
    expect(record.days[0]).toMatchObject({ session: 's3', allowance: 100000, shortened: { backbone: 0, collaborators: 0, pins: 0 }, ids: [] });
  });

  test('the MCP context path (no roster passed) and an unknown roster record nothing; delivery rows are unchanged', async () => {
    backbone();
    await start(1500, { roster: null });
    expect(raw()).toBeNull();
    await start(1500, { roster: { status: 'unknown', reason: 'timeout' } });
    expect(raw()).toBeNull();
    expect(rows()).toBeGreaterThan(0);
  });

  test("a failing record write rolls back only itself: the start and its delivery rows stand", async () => {
    backbone();
    db.exec(`CREATE TEMP TRIGGER fail_fit BEFORE INSERT ON project_meta WHEN NEW.key = '${START_FIT_KEY}'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const state = await start(1500);
    expect(raw()).toBeNull();
    const held = state.tier_1_content.length;
    expect(held).toBeGreaterThan(0);
    expect(rows()).toBe(held);
  });

  test('a start that delivers no full entry still records its sample', async () => {
    backbone(false);
    const state = await start(400);
    expect(state.tier_1_content).toHaveLength(0);
    expect(stored()!.days[0].shortened.backbone).toBe(3);
  });

  test('the write merges with what another writer stored since the selection, and leaves a newer format alone', () => {
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(START_FIT_KEY, JSON.stringify(chain(sample('2026-10-12', { pins: 2 }))));
    expect(recordStartFit(db, sample('2026-10-13', { pins: 3 }))).toBe(true);
    expect(stored()!.days.map(day => day.day)).toEqual(['2026-10-13', '2026-10-12']);
    db.exec(`UPDATE project_meta SET value = '{"version":2,"days":[]}' WHERE key = '${START_FIT_KEY}'`);
    expect(recordStartFit(db, sample('2026-10-14', { pins: 3 }))).toBe(false);
    expect(raw()!.value).toBe('{"version":2,"days":[]}');
    db.exec(`UPDATE project_meta SET value = 'garbage' WHERE key = '${START_FIT_KEY}'`);
    expect(recordStartFit(db, sample('2026-10-14', { pins: 3 }))).toBe(true);
    expect(stored()!.days).toHaveLength(1);
  });
});

describe('CP-stm-088 r3 A1/A2 - samples and the pattern', () => {
  test('one sample per date, newest first, at most seven; an older selection or a date older than all kept never writes', () => {
    const record = chain(...Array.from({ length: 9 }, (_, i) => sample(`2026-10-0${i + 1}`, { backbone: 2 })))!;
    expect(record.days).toHaveLength(START_FIT_DAYS);
    expect(record.days.map(day => day.day)[0]).toBe('2026-10-09');
    expect(record.days.at(-1)!.day).toBe('2026-10-03');
    expect(nextStartFit(ok(record), sample('2026-10-02', { backbone: 9 }))).toBeNull();
    const evening = { ...sample('2026-10-09', { backbone: 5 }), at: '2026-10-09T20:00:00.000Z' };
    const later = nextStartFit(ok(record), evening)!;
    expect(later.days[0]).toMatchObject({ at: '2026-10-09T20:00:00.000Z', shortened: { backbone: 5 } });
    // A slower selection that finishes after it never replaces it.
    expect(nextStartFit(ok(later), { ...sample('2026-10-09', { backbone: 1 }), at: '2026-10-09T19:00:00.000Z' })).toBeNull();
    // Out-of-order dates inside the kept window are placed by date.
    const gap = chain(sample('2026-10-01'), sample('2026-10-05'), sample('2026-10-03'))!;
    expect(gap.days.map(day => day.day)).toEqual(['2026-10-05', '2026-10-03', '2026-10-01']);
  });

  test('a same-day start with the same counts but different shortened IDs is a new sample (evidence), not a no-op', () => {
    const first = chain(sample('2026-10-09', { collaborators: 2 }, { ids: ['p:1', 'p:2'], ids_total: 2 }))!;
    const rotated = { ...sample('2026-10-09', { collaborators: 2 }, { ids: ['p:1', 'p:3'], ids_total: 2 }), at: '2026-10-09T10:00:00.000Z' };
    expect(nextStartFit(ok(first), rotated)!.days[0].ids).toEqual(['p:1', 'p:3']);
  });

  test('pattern: two misfit days at the latest allowance, the latest included', () => {
    expect(startFitPattern(chain(sample('2026-10-01', { pins: 3 }))).holds).toBe(false);
    const record = chain(sample('2026-10-01', { pins: 3 }), sample('2026-10-02'), sample('2026-10-03', { pins: 2 }))!;
    expect(startFitPattern(record)).toMatchObject({ holds: true, misfit_days: 2, observed_days: 3 });
    expect(startFitPattern(nextStartFit(ok(record), sample('2026-10-04'))).holds).toBe(false);
    // Misfits at another allowance do not count toward the latest allowance's pattern.
    const moved = chain(sample('2026-10-01', { pins: 3 }), sample('2026-10-02', { pins: 3 }, { allowance: 30000 }))!;
    expect(startFitPattern(moved)).toMatchObject({ holds: false, misfit_days: 1 });
    expect(startFitPattern(null).holds).toBe(false);
  });

  test('only model sections count: recent-change cuts and over-share alone are not a misfit', () => {
    const fits = chain(sample('2026-10-01', {}, { over_share: 747 }), sample('2026-10-02', {}, { over_share: 747 }));
    expect(startFitPattern(fits).holds).toBe(false);
  });

  test('IDs keep a capped list and the full count; stored records parse strictly', () => {
    expect(START_FIT_MAX_IDS).toBe(64);
    expect(parseStartFit(null)).toEqual({ state: 'none' });
    expect(parseStartFit('{"version":3,"days":[]}')).toEqual({ state: 'newer', version: 3 });
    for (const bad of ['', 'not json', '{"version":1}', '{"version":1,"days":[{"day":1}]}', '{"version":0,"days":[]}'])
      expect(parseStartFit(bad)).toEqual({ state: 'malformed' });
    expect(parseStartFit(JSON.stringify(chain(sample('2026-10-01'))))).toMatchObject({ state: 'ok' });
  });
});

describe('CP-stm-088 r3 B1/D1 - the condition and what quiets it', () => {
  test('the tag names allowance and per-section shortened counts and parses back', () => {
    const condition = { allowance: 25000, shortened: { backbone: 4, collaborators: 11, pins: 12 } };
    expect(conditionTag(condition)).toBe('startfit-a25000-b4-c11-p12');
    expect(parseConditionTag('startfit-a25000-b4-c11-p12')).toEqual(condition);
    for (const bad of ['startfit-25000-4-11-12', 'startfit-a25000-b4-c11', 'origin-user', 7]) expect(parseConditionTag(bad)).toBeNull();
  });

  test('covers: same allowance and no section shortened more; more in any section or another allowance re-arms', () => {
    const assessed = { allowance: 25000, shortened: { backbone: 4, collaborators: 11, pins: 12 } };
    expect(covers(assessed, assessed)).toBe(true);
    expect(covers(assessed, { allowance: 25000, shortened: { backbone: 2, collaborators: 11, pins: 0 } })).toBe(true);
    expect(covers(assessed, { allowance: 25000, shortened: { backbone: 5, collaborators: 11, pins: 12 } })).toBe(false);
    expect(covers(assessed, { allowance: 30000, shortened: { backbone: 0, collaborators: 0, pins: 0 } })).toBe(false);
  });

  test('only a current, tagged concept entry with the assessment subject counts', () => {
    const tag = ['startfit-a25000-b0-c11-p12'];
    seed(50, { subject: START_FIT_ASSESSMENT.subject_id, tags: tag, invalid: '2026-10-14 11:00:00' });
    seed(51, { subject: START_FIT_ASSESSMENT.subject_id, tags: tag, status: 'eliminated' });
    seed(52, { subject: START_FIT_ASSESSMENT.subject_id, subjectType: 'agent', tags: tag });
    seed(53, { subject: START_FIT_ASSESSMENT.subject_id, tags: ['other'] });
    seed(54, { subject: START_FIT_ASSESSMENT.subject_id, tags: tag, created: '2026-10-14 10:00:00' });
    const read = readStartFitAssessments(db);
    expect(read.map(entry => entry.entry_id)).toEqual(['p:54', 'p:53']);
    expect(read[1].conditions).toEqual([]);
    const record = chain(sample('2026-10-13', { collaborators: 11, pins: 12 }), sample('2026-10-14', { collaborators: 11, pins: 12 }));
    expect(startFitNoticeDue(record, () => read)).toMatchObject({ due: false, covering: { entry_id: 'p:54' } });
    const more = chain(sample('2026-10-13', { collaborators: 12, pins: 12 }), sample('2026-10-14', { collaborators: 12, pins: 12 }));
    expect(startFitNoticeDue(more, () => read).due).toBe(true);
  });
});

describe("CP-stm-088 r3 B1 - the Start fit notice in state-manager's instructions", () => {
  const config = { ...CONFIG_DEFAULTS, state_update_agents: ['primary'] };
  function pattern(): void {
    const record = chain(sample('2026-10-13', { collaborators: 11, pins: 12 }),
      sample('2026-10-14', { collaborators: 11, pins: 12 }, { over_share: 5292.4, held_tokens: 24849.25, full_fit_tokens: 41210.5 }));
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(START_FIT_KEY, JSON.stringify(record));
  }
  const NOTICE = '## Start fit\n\nSession starts in this project showed model entries as summary lines for lack of room on 2 of the last 2 observed start days, '
    + 'at an advisory held allowance of 25,000 rendered tokens. Latest sample (2026-10-14T09:00Z): collaborator profiles 11 of 13, kept in view 12 of 12 '
    + 'shown as summaries; standing decisions 5,292 rendered tokens over their share; everything except the index took 24,849 rendered tokens and would take '
    + 'about 41,211 with nothing shortened. This condition is `startfit-a25000-b0-c11-p12`. Assess it as Session-start model curation, item 11, Start fit, describes.';

  test('shown to state-manager while the pattern holds and nothing covers it; never to other agents or outside adoption', () => {
    pattern();
    const handler = new SystemInstructionHandler(db, config);
    const text = handler.getInstructions('state-manager', true, 'sm1')!;
    expect(text).toContain(NOTICE);
    expect(text.endsWith(NOTICE)).toBe(true);
    expect(handler.getInstructions('principal-opus', false, 'p1')).not.toContain('## Start fit');
    db.exec("UPDATE project_meta SET value = 'pending' WHERE key = 'migration_status'");
    expect(new SystemInstructionHandler(db, config).getInstructions('state-manager', true, 'sm9') ?? '').not.toContain('## Start fit');
  });

  test('a covering assessment quiets it for new sessions; a session keeps its own text; more shortening re-arms', () => {
    pattern();
    const handler = new SystemInstructionHandler(db, config);
    const first = handler.getInstructions('state-manager', true, 'sm1')!;
    expect(first).toContain('## Start fit');
    seed(60, { subject: START_FIT_ASSESSMENT.subject_id, tags: ['startfit-a25000-b0-c11-p12'] });
    expect(handler.getInstructions('state-manager', true, 'sm1')).toBe(first);
    expect(handler.getInstructions('state-manager', true, 'sm2')).not.toContain('## Start fit');
    const grown = chain(sample('2026-10-13', { collaborators: 11, pins: 12 }), sample('2026-10-15', { backbone: 1, collaborators: 11, pins: 12 }));
    db.prepare('UPDATE project_meta SET value = ? WHERE key = ?').run(JSON.stringify(grown), START_FIT_KEY);
    expect(handler.getInstructions('state-manager', true, 'sm3')).toContain('`startfit-a25000-b1-c11-p12`');
  });

  test('no record, a pattern that does not hold, or an unreadable record shows nothing', () => {
    const handler = new SystemInstructionHandler(db, config);
    expect(handler.getInstructions('state-manager', true, 'sm1')).not.toContain('## Start fit');
    expect(formatStartFitNotice(startFitPattern(chain(sample('2026-10-14', { pins: 1 }))))).toBeNull();
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(START_FIT_KEY, 'garbage');
    expect(new SystemInstructionHandler(db, config).getInstructions('state-manager', true, 'sm2')).not.toContain('## Start fit');
  });
});

describe('CP-stm-088 r3 D1 - sams_status start_fit', () => {
  test('reports no record, unreadable records, then the pattern, latest sample, kept days and covering assessment', () => {
    expect(startFitStatus(db, null)).toBe('no record');
    expect(startFitStatus(db, 'garbage')).toEqual({ unreadable: 'malformed record' });
    expect(startFitStatus(db, '{"version":2,"days":[]}')).toEqual({ unreadable: 'record format 2 is newer than this build reads' });
    const record = chain(sample('2026-10-13', { backbone: 4 }), sample('2026-10-14', { backbone: 4 }, { ids: ['p:2'], ids_total: 4 }))!;
    expect(startFitStatus(db, JSON.stringify(record))).toMatchObject({ pattern_holds: true, notice_due: true, misfit_days: 2,
      observed_days: 2, condition: 'startfit-a25000-b4-c0-p0', latest: { day: '2026-10-14', ids: ['p:2'], ids_total: 4 },
      days: [{ day: '2026-10-14' }, { day: '2026-10-13' }], assessments: [], covered_by: null });
    seed(61, { subject: START_FIT_ASSESSMENT.subject_id, tags: ['startfit-a25000-b4-c0-p0'] });
    expect(startFitStatus(db, JSON.stringify(record))).toMatchObject({ notice_due: false, covered_by: 'p:61',
      assessments: [{ entry_id: 'p:61', conditions: ['startfit-a25000-b4-c0-p0'] }] });
  });

  test('a failed assessment read is an error, not "no record" or a fit', () => {
    db.exec('ALTER TABLE state_entries RENAME TO state_entries_moved');
    const record = chain(sample('2026-10-13', { backbone: 4 }), sample('2026-10-14', { backbone: 4 }));
    expect(startFitStatus(db, JSON.stringify(record))).toHaveProperty('error');
    db.exec('ALTER TABLE state_entries_moved RENAME TO state_entries');
  });

  const windows = process.platform === 'win32' ? test : test.skip;
  windows('remote status with a start_fit record and an assessment releases its statements (no GC)', async () => {
    const local = fixture().db, fed = federationFixture(), remote = fed.project('other', OTHER);
    try {
      meta(remote.db, 'session_counter', '100');
      meta(remote.db, START_FIT_KEY, JSON.stringify(chain(sample('2026-10-13', { pins: 2 }), sample('2026-10-14', { pins: 2 }))));
      seedRemote(remote.db, 1, { entry_id: `${OTHER}:1`, content: 'assessment', subject_type: 'concept',
        subject_id: START_FIT_ASSESSMENT.subject_id, tags: JSON.stringify(['startfit-a25000-b0-c0-p2']) });
      remote.db.close(); Bun.gc(true);
      expect(() => { renameSync(remote.dbPath, `${remote.dbPath}.moved`); renameSync(`${remote.dbPath}.moved`, remote.dbPath); }).not.toThrow();
      const result = await getStatus({ readDb: local, federationDb: fed.fed, projectPath: 'C:/lifecycle-fixture', embeddingProvider: null }, { projects: ['other'] });
      expect(() => { renameSync(remote.dbPath, `${remote.dbPath}.moved`); renameSync(`${remote.dbPath}.moved`, remote.dbPath); }).not.toThrow();
      expect(result.projects[0]).toHaveProperty('curation.start_fit.covered_by', `${OTHER}:1`);
    } finally { Bun.gc(true); try { remote.db.close(); } catch { /* closed above */ } local.close(); fed.close(); }
  });
});
