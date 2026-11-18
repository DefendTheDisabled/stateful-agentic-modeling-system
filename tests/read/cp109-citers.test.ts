/**
 * CP-stm-109 C2: `sams_citers` — shape rules, lookup, exclusions, output and registration.
 * Author: Partner-Opus (ses_e804b74a4ffej5J9MkIU2jhlyn) 2026-10-27
 *
 * The S, P and X cases mirror the calibration registered before the tool first ran (S19-S20: revision 1)
 * (state-model Artifacts_Agents/evidence/cp109/c2/calibration/cases.json, synthetic section); the real-data cases
 * there run against frozen database copies by that directory's check.ts, not here.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestDb } from '../fixtures/test-helpers.js';
import { ownCitationPattern, ownProjectForms } from '../../src/core/citations.js';
import {
  CITERS_ARGS, CITERS_DESCRIPTION, CITERS_LIMITS, CITERS_MATCHES_SHOWN, classifyOccurrence, findCiters, shapeMatcher,
} from '../../src/read/citers.js';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { applyWriteToolRestrictions } from '../../src/plugin/config-hook.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-vectors.js';

const NAME = 'opencode-pr';
const UUID = '366f6a09-9684-4401-ae1b-fc4ff01a1173';
const TARGET = 1241;

/** [id, text, shape of the occurrence of 1241 (null: not listed; undefined: no occurrence), entry class]. */
const SHAPE_CASES: [string, string, string | null | undefined, 'cites' | 'may_cite' | 'none'][] = [
  ['S1', 'measured net-negative (`opencode-pr:1241`).', 'display', 'cites'],
  ['S2', 'per Evaluation1241 the', 'joined', 'may_cite'],
  ['S3', 'see 1240/1241 for', 'slash', 'may_cite'],
  ['S4', 'see opencode-pr:12410 for', undefined, 'none'],
  ['S5', 'OpenCode-PR:1241 holds', 'display', 'cites'],
  ['S6', `${UUID}:1241.`, 'display', 'cites'],
  ['S7', 'see state-model:1241 for', null, 'none'],
  ['S8', 'Commit bdce1241 on main', null, 'none'],
  ['S9', 'p = 0.1241.', null, 'none'],
  ['S10', 'opencode-pr:1240/1241 carry', 'display_list', 'cites'],
  ['S11', 'opencode-pr:1239, :1241 carry', 'display_list', 'cites'],
  ['S12', 'context-management:1059,:1241 carry', null, 'none'],
  ['S13', 'belongs to (:1241)', 'bare_colon', 'may_cite'],
  ['S14', 'a live deployment.1241 holds', 'runon', 'may_cite'],
  ['S15', 'opencode-pr:1241a', null, 'none'],
  ['S16', 'src/x.ts:1241', null, 'none'],
  ['S17', 'ses_eba1241bf6ffe', null, 'none'],
  ['S18', '1241 tokens', null, 'none'],
  // Revision 1 (cross-family review): a comma without a colon after an own citation can begin a count; a long list
  // is still followed back to its prefix.
  ['S19', 'In opencode-pr:1239, 1241 entries were delivered', 'list', 'may_cite'],
  ['S20', `opencode-pr:${Array.from({ length: 60 }, (_, i) => 1000 + i).join('/')}/1241 carry`, 'display_list', 'cites'],
];

function makeDb(): Database {
  const { db } = createTestDb();
  const meta = db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of [['project_id', NAME], ['project_name', NAME], ['project_uuid', UUID]]) meta.run(k, v);
  return db;
}

interface Extra { summary?: string; type?: string; invalid?: string; priority?: string; tags?: string[]; foundational?: boolean; version?: number }
function add(db: Database, n: number, content: string, extra: Extra = {}): string {
  const id = `${UUID}:${n}`;
  db.query(`INSERT INTO state_entries (entry_id, type, title, content, compact_summary, section, actor_type, injection_priority, tags,
      foundational, invalid_at, epistemic_status, version) VALUES (?, ?, ?, ?, ?, 'test', 'agent', ?, ?, ?, ?, ?, ?)`)
    .run(id, extra.type ?? 'observation', `Entry ${n}`, content, extra.summary ?? null, extra.priority ?? 'SEARCH_AVAILABLE',
      JSON.stringify(extra.tags ?? []), extra.foundational ? 1 : 0, extra.invalid ?? null, extra.invalid ? 'superseded' : 'asserted', extra.version ?? 1);
  return id;
}

const classOf = (result: ReturnType<typeof findCiters>, n: number): string =>
  result.entries.find(e => e.entry_id === `${NAME}:${n}`)?.refers ?? 'none';

describe('CP-109 C2 shape rules', () => {
  const matcher = shapeMatcher({ name: NAME, uuid: UUID });
  for (const [id, text, shape] of SHAPE_CASES) {
    test(`${id}: ${text}`, () => {
      const m = /(?<!\d)1241(?!\d)/.exec(text);
      if (shape === undefined) { expect(m).toBeNull(); return; }
      expect(m).not.toBeNull();
      expect(classifyOccurrence(text, m!.index, m!.index + 4, matcher)).toBe(shape as never);
    });
  }

  test('display is exactly what CP-100\'s ownCitationPattern finds for the number', () => {
    for (const [, text] of SHAPE_CASES) {
      const pattern = ownCitationPattern(NAME, UUID);
      const viaPattern = [...text.matchAll(pattern)].some(m => m[1] === '1241');
      const m = /(?<!\d)1241(?!\d)/.exec(text);
      const viaRules = !!m && classifyOccurrence(text, m.index, m.index + 4, matcher) === 'display';
      expect(viaRules).toBe(viaPattern);
    }
  });
});

describe('CP-109 C2 findCiters', () => {
  let db: Database;
  beforeEach(() => { db = makeDb(); add(db, TARGET, 'The target entry. It cites itself as opencode-pr:1241.'); });
  afterEach(() => db.close());

  test('each registered shape case is classed as registered', () => {
    SHAPE_CASES.forEach(([, text], i) => add(db, 2001 + i, text));
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`] });
    SHAPE_CASES.forEach(([id, , , cls], i) => expect(`${id}:${classOf(result, 2001 + i)}`).toBe(`${id}:${cls}`));
    expect(result.targets).toEqual([{ entry_id: `${NAME}:${TARGET}`, title: `Entry ${TARGET}`, status: 'current' }]);
    expect(result.limits).toBe(CITERS_LIMITS);
  });

  test('phrases: summary-only, case-insensitive, a citer stays a citer, no hit', () => {
    add(db, 3001, 'No mention here.', { summary: 'Keepalive covers 2.5–5.3% of writes.' });
    add(db, 3002, 'The CACHE HOLD arm');
    add(db, 3003, 'opencode-pr:1241 and cache hold');
    add(db, 3004, 'nothing', { summary: 'nothing' });
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`], phrases: ['2.5–5.3', 'cache hold'] });
    expect([3001, 3002, 3003, 3004].map(n => classOf(result, n))).toEqual(['restates', 'restates', 'cites', 'none']);
    const p1 = result.entries.find(e => e.entry_id === `${NAME}:3001`)!;
    expect(p1.matches).toEqual([{ phrase: '2.5–5.3', field: 'compact_summary', text: 'Keepalive covers 2.5–5.3% of writes.' }]);
    const p3 = result.entries.find(e => e.entry_id === `${NAME}:3003`)!;
    expect(p3.matches.map(m => m.form ?? m.phrase)).toEqual(['display', 'cache hold']);
  });

  test('exclusions: the target itself, a replaced citer, a retired-type citer', () => {
    add(db, 4001, 'cites opencode-pr:1241', { invalid: '2026-10-20 00:00:00' });
    add(db, 4002, 'cites opencode-pr:1241', { type: 'context_consolidated' });
    add(db, 4003, 'cites opencode-pr:1241');
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`] });
    expect(result.entries.map(e => e.entry_id)).toEqual([`${NAME}:4003`]);
  });

  test('a target that cites another target in the same call is listed for that one only; its own words are not restatements', () => {
    add(db, 6001, 'Successor. Opencode-pr:1241 owns the commission; see also opencode-pr:6001.', { summary: 'cache hold note' });
    add(db, 6002, 'Unrelated target with cache hold wording.');
    add(db, 6003, 'cites opencode-pr:6001');
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`, `${NAME}:6001`, `${NAME}:6002`], phrases: ['cache hold'] });
    const ids = result.entries.map(e => e.entry_id);
    // The old code dropped 6001 as a citer of 1241 because 6001 was itself a target (the field miss behind opencode-pr:2251).
    expect(ids).toContain(`${NAME}:6001`);
    const row = result.entries.find(e => e.entry_id === `${NAME}:6001`)!;
    expect(row.refers).toBe('cites');
    expect(row.matches.map(m => m.of ?? m.phrase)).toEqual([`${NAME}:1241`]);
    // The first target cites itself ('It cites itself as opencode-pr:1241') and is still not listed; 6002 only holds the phrase.
    expect(ids).not.toContain(`${NAME}:${TARGET}`);
    expect(ids).not.toContain(`${NAME}:6002`);
    expect(classOf(result, 6003)).toBe('cites');
  });

  test('targets: other project, missing ID, replaced entry, the same entry named twice', () => {
    add(db, 5001, 'Old version.', { invalid: '2026-10-20 00:00:00' });
    add(db, 5002, 'cites opencode-pr:5001 and opencode-pr:1241');
    const result = findCiters(db, { entry_ids: ['state-model:1241', `${NAME}:99999`, `${NAME}:5001`, `${UUID}:1241`, `${NAME}:1241`] });
    expect(result.targets).toEqual([
      { entry_id: 'state-model:1241', error: "not an entry ID of this project; sams_citers reads this project's entries only" },
      { entry_id: `${NAME}:99999`, error: 'no entry with this ID' },
      { entry_id: `${NAME}:5001`, title: 'Entry 5001', status: 'replaced', current_successor: null },
      { entry_id: `${NAME}:1241`, title: `Entry ${TARGET}`, status: 'current' },
    ]);
    const row = result.entries.find(e => e.entry_id === `${NAME}:5002`)!;
    expect(row.matches.map(m => m.of)).toEqual([`${NAME}:5001`, `${NAME}:1241`]);
  });

  test('row fields, marks, order and the match cap', () => {
    add(db, 6001, 'see :1241 here');
    add(db, 6002, 'opencode-pr:1241', { priority: 'SEARCH_AVAILABLE', tags: ['x', 'startindex-20261027T2200Z'], version: 4 });
    add(db, 6003, 'opencode-pr:1241', { priority: 'ALWAYS_LOADED', foundational: true });
    add(db, 6004, 'opencode-pr:1241 '.repeat(CITERS_MATCHES_SHOWN + 2));
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`] });
    expect(result.entries.map(e => [e.entry_id, e.refers])).toEqual([
      [`${NAME}:6003`, 'cites'], [`${NAME}:6002`, 'cites'], [`${NAME}:6004`, 'cites'], [`${NAME}:6001`, 'may_cite'],
    ]);
    const marked = result.entries[1];
    expect([marked.marks, marked.version, marked.foundational, marked.injection_priority]).toEqual([['startindex-20261027T2200Z'], 4, false, 'SEARCH_AVAILABLE']);
    expect(result.entries[0].foundational).toBe(true);
    const many = result.entries[2];
    expect([many.matches.length, many.more_matches]).toEqual([CITERS_MATCHES_SHOWN, 2]);
    expect(result.counts).toEqual({ cites: 3, may_cite: 1, restates: 0 });
  });

  test('match text keeps the surrounding text on one line, cut with ellipses', () => {
    add(db, 7001, `${'a'.repeat(150)}\nopencode-pr:1241\n${'b'.repeat(150)}`);
    const text = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`] }).entries[0].matches[0].text;
    // 100 characters each side of the number: 87 a's, the newline and the 12-character prefix before it.
    expect(text).toBe(`…${'a'.repeat(87)} opencode-pr:1241 ${'b'.repeat(99)}…`);
  });
});

describe('CP-109 C2 description text', () => {
  test('limits states the 2,000-character list window the boundary test pins (audit F1)', () => {
    expect(CITERS_LIMITS).toContain('List matching reads only the 2,000 characters before each number: in a list longer than that, a member may be missed or reported only as `may_cite`.');
    expect(CITERS_LIMITS.indexOf('List matching')).toBeLessThan(CITERS_LIMITS.indexOf('Not found:'));
  });

  test('says what each class means and what to do with may_cite', () => {
    expect(CITERS_DESCRIPTION).toContain('Cascade review');
    expect(CITERS_DESCRIPTION).toContain('`may_cite` is only the number in an older shape');
    expect(CITERS_DESCRIPTION).toContain('read the match before treating it as a citation');
    expect(CITERS_DESCRIPTION).toContain('`sams_search` cannot, since it does not match summaries');
    expect(CITERS_DESCRIPTION).toContain('`startindex-` marks');
    expect(CITERS_ARGS.phrases).toContain('compact_summary');
  });
});

describe('CP-109 C2 tool registration', () => {
  let dir: string;
  let state: SAMSPluginState | null = null;
  beforeEach(() => {
    dir = join(tmpdir(), `sams-cp109-citers-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    state = initializeTestPlugin({ projectPath: dir, embeddingProvider: new MockEmbeddingProvider() });
  });
  afterEach(() => {
    if (state) shutdownPlugin(state);
    state = null;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const deps = (budget?: number) => ({
    db: state!.db!, readDb: state!.readDb!, embeddingProvider: state!.embeddingProvider, sessionManager: state!.sessionManager,
    federationDb: state!.federationDb, projectPath: state!.projectPath, sessionDb: state!.sessionDb,
    resolvedConfig: budget ? { ...state!.resolvedConfig, read_output_max_bytes: budget } : state!.resolvedConfig,
  });

  test('state-manager only: in SAMS_WRITE_TOOLS, denied to other agents by the config hook', () => {
    expect(SAMS_WRITE_TOOLS).toContain('sams_citers');
    const config: any = { agent: { 'state-manager': {}, 'associate-gpt': {} } };
    applyWriteToolRestrictions(config);
    expect(config.permission.sams_citers).toBe('deny');
    expect(config.agent['state-manager'].permission.sams_citers).toBe('allow');
  });

  test('execute returns the lined result, and parts under a small budget', async () => {
    const db = state!.db!;
    const { name, canonical } = ownProjectForms(db);
    const insert = db.query(`INSERT INTO state_entries (entry_id, type, title, content, actor_type) VALUES (?, 'observation', ?, ?, 'agent')`);
    insert.run(`${canonical}:900`, 'Target', 'The target.');
    for (let i = 1; i <= 12; i++) insert.run(`${canonical}:${900 + i}`, `Citer ${i}`, `Relies on ${name}:900 for item ${i}. ${'x'.repeat(200)}`);
    const tools = createOpenCodeTools(deps() as never);
    const whole = JSON.parse(String(await tools.sams_citers.execute({ entry_ids: [`${name}:900`] } as never, {} as never)));
    expect(whole.counts).toEqual({ cites: 12, may_cite: 0, restates: 0 });
    expect(whole.entries).toEqual(findCiters(db, { entry_ids: [`${name}:900`] }).entries);
    const small = createOpenCodeTools(deps(1500) as never);
    const first = String(await small.sams_citers.execute({ entry_ids: [`${name}:900`] } as never, {} as never));
    const header = JSON.parse(first.split('\n')[0]);
    expect(header.output_part.complete).toBe(false);
    expect(header.output_part.continue_with.entry_ids).toEqual([`${name}:900`]);
    expect(typeof header.output_part.continue_with.output_cursor).toBe('string');
  });

  test('execute enforces the declared bounds, not only the schema (audit F2)', async () => {
    const db = state!.db!;
    const { name, canonical } = ownProjectForms(db);
    const insert = db.query(`INSERT INTO state_entries (entry_id, type, title, content, actor_type) VALUES (?, 'observation', ?, ?, 'agent')`);
    insert.run(`${canonical}:900`, 'Target', 'The target.');
    insert.run(`${canonical}:901`, 'Citer', `Relies on ${name}:900.`);
    const tools = createOpenCodeTools(deps() as never);
    const run = async (args: unknown) => JSON.parse(String(await tools.sams_citers.execute(args as never, {} as never)));
    const ids = (n: number) => Array.from({ length: n }, () => `${name}:900`);
    // Confusable positives at each bound: the same handler answers them normally.
    expect((await run({ entry_ids: ids(20) })).counts.cites).toBe(1);
    expect((await run({ entry_ids: ids(1), phrases: ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee'] })).counts.cites).toBe(1);
    for (const [args, field] of [
      [{ entry_ids: ids(21) }, 'entry_ids'],
      [{ entry_ids: [] }, 'entry_ids'],
      [{ entry_ids: `${name}:900` }, 'entry_ids'],
      [{ entry_ids: ids(1), phrases: ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'ffff'] }, 'phrases'],
      [{ entry_ids: ids(1), phrases: ['abc'] }, 'phrases'],
    ] as const) {
      const out = await run(args);
      expect(out.code).toBe('VALIDATION');
      expect(out.field).toBe(field);
      expect(out.entries).toBeUndefined();
    }
  });
});

describe('CP-109 C2 audit boundaries', () => {
  let db: Database;
  beforeEach(() => { db = makeDb(); add(db, TARGET, 'The target entry.'); });
  afterEach(() => db.close());

  test('a list member is listed while its own prefix is within the 2,000-character window, not beyond (F1)', () => {
    // pre = 'opencode-pr:' (12) + k members of 6 characters ('3000, '): k = 331 -> 1,998 characters, k = 332 -> 2,004.
    const list = (k: number) => Array.from({ length: k }, (_, i) => String(3000 + i)).join(', ');
    add(db, 5001, `${NAME}:${list(331)}, ${TARGET} end`);
    add(db, 5002, `${NAME}:${list(332)}, ${TARGET} end`);
    const result = findCiters(db, { entry_ids: [`${NAME}:${TARGET}`] });
    expect(classOf(result, 5001)).toBe('may_cite');
    expect(result.entries.find(e => e.entry_id === `${NAME}:5001`)!.matches[0].form).toBe('list');
    expect(classOf(result, 5002)).toBe('none');
  });

  test('findCiters itself refuses arguments past the declared bounds (F2)', () => {
    const ids = (n: number) => Array.from({ length: n }, () => `${NAME}:${TARGET}`);
    expect(() => findCiters(db, { entry_ids: ids(20) })).not.toThrow();
    expect(() => findCiters(db, { entry_ids: ids(21) })).toThrow(/entry_ids/);
    expect(() => findCiters(db, { entry_ids: ids(1), phrases: ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'ffff'] })).toThrow(/phrases/);
  });
});
