/**
 * CP-stm-117 C4 v0.4 (§7 Fit assessment): the assessed held size in condition tags; coverage until the start grows past
 * 1.2 times it (a tag without a size: 1.2 times the allowance); same-day equivalence unchanged.
 * Author: Partner-Opus 2026-11-01T20:35-06:00 (CP-stm-117 implementation owner)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import {
  START_FIT_KEY, START_FIT_ASSESSMENT, START_FIT_GROWTH, nextStartFit, parseStartFit, startFitPattern, formatStartFitNotice,
  startFitStatus, startFitNoticeDue, readStartFitAssessments, conditionTag, parseConditionTag, covers, sampleCondition,
  type StartFitSample, type StartFitRecord, type ParsedStartFit, type StartFitCondition, type SampledCondition,
} from '../../src/injection/start-fit.js';

const T = '2026-10-14T12:00:00.000Z';
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

let next = 100;
function assess(tag: string): void {
  const n = next++;
  db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,injection_priority,subject_type,
    subject_id,created_at,modified_at,tags,epistemic_status,actor_type) VALUES (?,'observation','start-fit',?,?,?,?,'SEARCH_AVAILABLE',
    'concept',?,?,?,?,'asserted','agent')`).run(`p:${n}`, `Assessment ${n}`, 'Assessed.', 'Assessed.', JSON.stringify({ compact_summary_source: 'agent_generated' }),
    START_FIT_ASSESSMENT.subject_id, `2026-10-01 00:${String(n % 60).padStart(2, '0')}:00`, '2026-10-01 00:00:00', JSON.stringify([tag]));
}
const ok = (record: StartFitRecord | null): ParsedStartFit => record ? { state: 'ok', record } : { state: 'none' };
function sample(day: string, held: number, extra: Partial<StartFitSample> = {}): StartFitSample {
  return { day, at: `${day}T09:00:00.000Z`, session: 's', notice_key: null, allowance: 25000,
    shortened: { backbone: 4, collaborators: 11, pins: 12 }, entries: { backbone: 6, collaborators: 13, pins: 12 },
    held_tokens: held, full_fit_tokens: 41000, over_share: 0, ids: [], ids_total: 0, ...extra };
}
const chain = (...samples: StartFitSample[]) => samples.reduce<StartFitRecord | null>((record, s) => nextStartFit(ok(record), s) ?? record, null);
/** Two observed misfit days, the latest at `held`. */
const pattern = (held: number, extra: Partial<StartFitSample> = {}) => chain(sample('2026-10-13', held, extra), sample('2026-10-14', held, extra));
const due = (record: StartFitRecord | null) => startFitNoticeDue(record, () => readStartFitAssessments(db)).due;
const cond = (held: number | null, allowance = 25000): StartFitCondition => ({ allowance, shortened: { backbone: 4, collaborators: 11, pins: 12 }, held });
/** A current (sampled) condition: its size is always known. */
const cur = (held: number, allowance = 25000): SampledCondition => ({ allowance, shortened: { backbone: 4, collaborators: 11, pins: 12 }, held });

describe('CP-stm-117 C4 - the size in the tag', () => {
  test('the emitted tag is the stored held_tokens rounded to a whole token, the same before and after serialization', () => {
    const record = pattern(25989.75)!;
    expect(conditionTag(sampleCondition(record.days[0]))).toBe('startfit-a25000-b4-c11-p12-h25990');
    const stored = parseStartFit(JSON.stringify(record));
    expect(stored.state).toBe('ok');
    const reread = (stored as { record: StartFitRecord }).record.days[0];
    expect(conditionTag(sampleCondition(reread))).toBe('startfit-a25000-b4-c11-p12-h25990');
    // No second size field is stored on a sample.
    expect(Object.keys(reread).filter(key => /held/.test(key))).toEqual(['held_tokens']);
    expect(JSON.stringify(record)).not.toContain('"held":');
  });

  test('both tag forms parse; the legacy one renders as written; malformed sizes are rejected', () => {
    expect(parseConditionTag('startfit-a25000-b4-c11-p12-h25990')).toEqual(cond(25990));
    expect(parseConditionTag('startfit-a25000-b4-c11-p12')).toEqual(cond(null));
    expect(conditionTag(cond(null))).toBe('startfit-a25000-b4-c11-p12');
    for (const bad of ['startfit-a25000-b4-c11-p12-h', 'startfit-a25000-b4-c11-p12-h25990-x', 'startfit-a25000-b4-c11-p12-h-1',
      `startfit-a25000-b4-c11-p12-h${'9'.repeat(320)}`, 'startfit-a25000-b4-c11-p12-H25990']) expect(parseConditionTag(bad)).toBeNull();
  });

  test('the status view and the notice show the sized tag; legacy assessment tags show as written', () => {
    const record = pattern(25989.75)!;
    assess('startfit-a25000-b4-c11-p12');      // legacy: covers up to 30,000
    const status = startFitStatus(db, JSON.stringify(record)) as { condition: string; assessments: Array<{ conditions: string[] }>; covered_by: string | null };
    expect(status.condition).toBe('startfit-a25000-b4-c11-p12-h25990');
    expect(status.assessments[0].conditions).toEqual(['startfit-a25000-b4-c11-p12']);
    expect(status.covered_by).toBe('p:100');
    expect(formatStartFitNotice(startFitPattern(record))).toContain('This condition is `startfit-a25000-b4-c11-p12-h25990`.');
  });
});

describe('CP-stm-117 C4 - coverage by growth from the assessed size', () => {
  test('an assessment covers its own sample; 25,990 covers 31,188 and not the next whole size above', () => {
    expect(START_FIT_GROWTH).toBe(1.2);
    for (const held of [25989.75, 25990, 26000.25, 1, 0]) expect(covers(sampleCondition(sample('d', held)), sampleCondition(sample('d', held)))).toBe(true);
    const assessed = cond(25990);
    expect(covers(assessed, cur(31188))).toBe(true);
    expect(covers(assessed, sampleCondition(sample('d', 31188.25)))).toBe(true);    // rounds to 31,188
    expect(covers(assessed, sampleCondition(sample('d', 31188.5)))).toBe(false);    // rounds to 31,189
    expect(covers(assessed, cur(31189))).toBe(false);
  });

  test('opencode-pr: assessed at 26K, now at 44K, re-arms; shrinking stays quiet; shrink then regrow past 1.2x re-arms', () => {
    assess('startfit-a25000-b4-c11-p12-h26000');
    expect(due(pattern(26000))).toBe(false);
    expect(due(pattern(44000))).toBe(true);
    expect(due(pattern(18000))).toBe(false);              // shrink
    expect(due(pattern(31200))).toBe(false);              // regrow to exactly 1.2x the assessed size
    expect(due(pattern(31201))).toBe(true);               // past it: measured from the assessed size, not the low point
  });

  test('allowance and count changes re-arm, as before; a new assessment at a larger size covers a smaller condition', () => {
    assess('startfit-a25000-b4-c11-p12-h26000');
    expect(due(pattern(26000, { allowance: 30000 }))).toBe(true);
    expect(due(pattern(26000, { shortened: { backbone: 5, collaborators: 11, pins: 12 } }))).toBe(true);
    expect(due(pattern(26000, { shortened: { backbone: 3, collaborators: 11, pins: 12 } }))).toBe(false);
    assess('startfit-a25000-b4-c11-p12-h44000');
    expect(due(pattern(44000))).toBe(false);
    expect(due(pattern(30000))).toBe(false);
  });

  test('a tag without a size covers up to 1.2 times the allowance (30,000 at 25K) and not above', () => {
    assess('startfit-a25000-b4-c11-p12');
    expect(due(pattern(30000))).toBe(false);
    expect(due(pattern(30000.4))).toBe(false);           // rounds to 30,000
    expect(due(pattern(30001))).toBe(true);
    expect(due(pattern(44000))).toBe(true);
  });

  test('zero allowance: a tag without a size covers only a zero-sized start', () => {
    expect(covers(cond(null, 0), cur(0, 0))).toBe(true);
    expect(covers(cond(null, 0), cur(1, 0))).toBe(false);
    expect(covers(cond(0, 0), cur(0, 0))).toBe(true);
  });
});

describe('CP-stm-117 C4 - the sampler is unchanged', () => {
  test('same-day equivalence ignores size: a same-day rise is not a new sample, so it shows on the next observed day', () => {
    const first = chain(sample('2026-10-14', 26000))!;
    expect(nextStartFit(ok(first), { ...sample('2026-10-14', 44000), at: '2026-10-14T10:00:00.000Z' })).toBeNull();
    const nextDay = nextStartFit(ok(first), sample('2026-10-15', 44000))!;
    expect(nextDay.days.map(day => day.held_tokens)).toEqual([44000, 26000]);
  });

  test('two observed misfit days are still required; size alone never makes a pattern', () => {
    assess('startfit-a25000-b4-c11-p12-h20000');
    expect(due(chain(sample('2026-10-14', 44000)))).toBe(false);
    const fits = { shortened: { backbone: 0, collaborators: 0, pins: 0 } };
    expect(due(chain(sample('2026-10-13', 44000, fits), sample('2026-10-14', 44000, fits)))).toBe(false);
    expect(due(pattern(44000))).toBe(true);
  });

  test('newer and malformed records and CP-104 optional fields are read as before', () => {
    expect(startFitStatus(db, '{"version":2,"days":[]}')).toEqual({ unreadable: 'record format 2 is newer than this build reads' });
    expect(startFitStatus(db, 'garbage')).toEqual({ unreadable: 'malformed record' });
    const withFields = pattern(26000, { held_cited_not_current: { citations: 1, entries: 1, by_state: { superseded: 1 }, checked: true },
      stale_pointers: { total: 1, pairs: [['p:1', 'content', 'p:2']] } })!;
    expect(parseStartFit(JSON.stringify(withFields)).state).toBe('ok');
    expect((startFitStatus(db, JSON.stringify(withFields)) as { condition: string }).condition).toBe('startfit-a25000-b4-c11-p12-h26000');
  });

  test('state-manager sees the sized tag in its Start fit notice; an assessment of a larger size quiets it', () => {
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(START_FIT_KEY, JSON.stringify(pattern(26000.25)));
    const config = { ...CONFIG_DEFAULTS, state_update_agents: ['primary'] };
    expect(new SystemInstructionHandler(db, config).getInstructions('state-manager', true, 'sm1')).toContain('`startfit-a25000-b4-c11-p12-h26000`');
    assess('startfit-a25000-b4-c11-p12-h30000');
    expect(new SystemInstructionHandler(db, config).getInstructions('state-manager', true, 'sm2') ?? '').not.toContain('## Start fit');
  });
});
