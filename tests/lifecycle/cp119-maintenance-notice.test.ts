/**
 * CP-stm-119 C1–C4 (§6): the Maintenance notice's two kinds, the 30-day UTC boundary, stable order, the cap and the
 * session rotation over the whole eligible list; zero-count omission; state-manager-only, exact-adopted wiring frozen with
 * the session snapshot, non-fatal and logged; the switch; `sams_status` `curation.maintenance` local, foreign and failing;
 * the config key's project-over-global merge.
 * Author: Partner-Opus 2026-11-01T20:30-06:00 (ses_e6606cc3bffe4R24XdBP5nMGjR)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { federationFixture, OTHER } from '../fixtures/cp084.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import {
  MAINT_LIST_MAX, MAINT_TODO_DAYS, formatMaintenanceNotice, maintenanceNoticeFor, rotateIds, utcMs, waitingItems, waitingLimits,
  waitingTodos, type MaintenanceItems,
} from '../../src/lifecycle/maintenance-notice.js';
import { getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { sessionHash } from '../../src/repair/queue.js';
import { getStatus } from '../../src/read/status.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS, resolveConfig } from '../../src/plugin/config.js';
import { samsDebug } from '../../src/core/debug.js';
import { TEMPLATE_MANIFEST } from '../../src/plugin/installer.js';
import { LIMIT_REACH_ALL_TAG, LIMIT_REACH_SCOPED_TAG } from '../../src/constants.js';

const T = '2026-11-01T12:00:00.000Z';
const NOW = Date.parse(T);
const OLD = '2026-09-01 00:00:00';
const RECENT = '2026-10-20 00:00:00';
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

interface Seed { type: string; section: string | null; priority: string; modified: string; invalid: string | null; status: string;
  tags: string[] | null; triggers: string[] | null; id: string }
function seed(target: Database, n: number, options: Partial<Seed> = {}): string {
  const entryId = options.id ?? `p:${n}`;
  target.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,epistemic_status,
    injection_priority,created_at,modified_at,invalid_at,tags,triggers,estimated_tokens,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent')`).run(
    entryId, options.type ?? 'todo', options.section ?? null, `Title ${n}`, `Body ${n}`, `Summary ${n}`,
    JSON.stringify({ compact_summary_source: 'agent_generated' }), options.status ?? 'asserted', options.priority ?? 'SEARCH_AVAILABLE',
    '2026-08-01 00:00:00', options.modified ?? OLD, options.invalid ?? null,
    options.tags === undefined ? null : JSON.stringify(options.tags), options.triggers === undefined ? null : JSON.stringify(options.triggers), 50);
  return entryId;
}
const limit = (n: number, options: Partial<Seed> = {}) =>
  seed(db, n, { type: 'constraint', section: 'standing-decisions', priority: 'ALWAYS_LOADED', tags: [LIMIT_REACH_ALL_TAG], ...options });
const items = (todos: string[], limits: string[]): MaintenanceItems =>
  ({ todos: { count: todos.length, ids: todos }, limits: { count: limits.length, ids: limits } });

describe('CP-stm-119 C1 - what is eligible', () => {
  test('open to-dos: current, SEARCH_AVAILABLE and unchanged for 30 days; pinned, archived, replaced, eliminated, recent and other types are not', () => {
    seed(db, 1, { modified: '2026-08-15 00:00:00' });
    seed(db, 2, { priority: 'ALWAYS_LOADED' });
    seed(db, 3, { priority: 'ARCHIVE' });
    seed(db, 4, { invalid: '2026-09-02 00:00:00', status: 'superseded' });
    seed(db, 5, { status: 'eliminated' });
    seed(db, 6, { type: 'observation' });
    seed(db, 7, { modified: RECENT });
    seed(db, 8, { status: 'hypothesis', modified: '2026-08-10 00:00:00' });
    expect(waitingTodos(db, NOW)).toEqual({ count: 2, ids: ['p:8', 'p:1'] });
    expect(MAINT_TODO_DAYS).toBe(30);
  });

  test('the 30-day boundary is inclusive and every stored form is read as UTC', () => {
    seed(db, 1, { modified: '2026-10-02 12:00:00' });            // exactly 30 days
    seed(db, 2, { modified: '2026-10-02 12:00:01' });            // one second short
    seed(db, 3, { modified: '2026-10-02T12:00:00' });            // ISO without a zone: UTC, not local time
    seed(db, 4, { modified: '2026-10-02T06:59:00-05:00' });      // 11:59Z
    seed(db, 5, { modified: '2026-10-02T07:30:00-05:00' });      // 12:30Z
    seed(db, 6, { modified: '2026-10-02T11:00:00.000Z' });
    seed(db, 7, { modified: 'not a time' });
    // bun test runs in UTC, where local and UTC readings agree: repeat in a zone where they do not.
    const zone = process.env.TZ;
    process.env.TZ = 'America/Chicago';
    try {
      expect(waitingTodos(db, NOW).ids).toEqual(['p:6', 'p:4', 'p:1', 'p:3']);
      expect(utcMs('2026-10-02T12:00:00')).toBe(Date.parse('2026-10-02T12:00:00Z'));
    } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
    expect(waitingTodos(db, NOW).ids).toEqual(['p:6', 'p:4', 'p:1', 'p:3']);
    expect(utcMs('2026-10-02 12:00:00')).toBe(Date.parse('2026-10-02T12:00:00Z'));
    expect(utcMs(null)).toBeNaN();
  });

  test('stable order is oldest modified_at, then row id - not entry number', () => {
    seed(db, 20, { modified: '2026-08-02 00:00:00' });
    seed(db, 10, { modified: '2026-08-02 00:00:00' });
    seed(db, 30, { modified: '2026-08-01 00:00:00' });
    expect(waitingTodos(db, NOW).ids).toEqual(['p:30', 'p:20', 'p:10']);
  });

  test("limits: CP-stm-118's untagged and scoped-without-triggers predicates, on current limits only; counts agree with its curation checks", async () => {
    limit(3);                                                              // all reach: not listed
    limit(4, { tags: ['origin-user'], modified: '2026-08-04 00:00:00' }); // no reach tag
    limit(5, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['a phrase'] });  // scoped with a phrase: not listed
    limit(6, { tags: [LIMIT_REACH_SCOPED_TAG], modified: '2026-08-06 00:00:00' });              // scoped, no triggers
    limit(7, { tags: [LIMIT_REACH_SCOPED_TAG, LIMIT_REACH_ALL_TAG], modified: '2026-08-07 00:00:00' }); // both: untagged
    limit(8, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['  '], status: 'hypothesis', modified: '2026-08-08 00:00:00' });
    limit(9, { tags: null, modified: RECENT });                              // untagged regardless of age
    limit(10, { tags: ['origin-user'], invalid: '2026-09-02 00:00:00' });
    limit(11, { tags: ['origin-user'], priority: 'ARCHIVE' });
    limit(12, { tags: ['origin-user'], status: 'eliminated' });
    seed(db, 13, { type: 'constraint', section: 'other', tags: null });
    seed(db, 14, { type: 'decision', section: 'standing-decisions', tags: null });
    const listed = waitingLimits(db);
    expect(listed).toEqual({ count: 5, ids: ['p:4', 'p:6', 'p:7', 'p:8', 'p:9'] });
    const report = await getMaintenanceCandidates(db);
    expect(listed.count).toBe((report.untagged_limits as number) + (report.scoped_without_triggers as number));
  });

  test('each kind returns its whole eligible list, not a capped prefix', () => {
    for (let n = 1; n <= 15; n++) seed(db, n, { modified: `2026-08-${String(n).padStart(2, '0')} 00:00:00` });
    const all = waitingItems(db, NOW);
    expect(all.todos.count).toBe(15);
    expect(all.todos.ids).toEqual(Array.from({ length: 15 }, (_, i) => `p:${i + 1}`));
    expect(all.limits).toEqual({ count: 0, ids: [] });
  });
});

describe('CP-stm-119 C1 - the notice text, cap and rotation', () => {
  const UUID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  test('the exact text, IDs in display form; a kind with nothing eligible is omitted; nothing eligible is no notice', () => {
    const both = formatMaintenanceNotice('state-model', items([`${UUID}:424`, `${UUID}:425`], [`${UUID}:1197`]), undefined);
    expect(both).toBe([
      '## Maintenance',
      '',
      'Upkeep in this project that no request is likely to reach:',
      '- open to-dos unchanged for 30 days or more: 2 (state-model:424, state-model:425)',
      '- standing limits without a reach tag, or scoped without triggers: 1 (state-model:1197)',
      "After your request, handle what it can carry, as your instructions' Maintenance section describes.",
    ].join('\n'));
    const todosOnly = formatMaintenanceNotice('p', items(['p:1'], []), 'ses_x')!;
    expect(todosOnly).toContain('- open to-dos unchanged for 30 days or more: 1 (p:1)');
    expect(todosOnly).not.toContain('standing limits');
    const limitsOnly = formatMaintenanceNotice('p', items([], ['p:2']), 'ses_x')!;
    expect(limitsOnly).toContain('- standing limits without a reach tag, or scoped without triggers: 1 (p:2)');
    expect(limitsOnly).not.toContain('open to-dos');
    expect(formatMaintenanceNotice('p', items([], []), 'ses_x')).toBeNull();
    // Without a project name, stored IDs are shown as stored.
    expect(formatMaintenanceNotice('', items([`${UUID}:9`], []), undefined)).toContain(`(${UUID}:9)`);
  });

  test('at most ten listed, every one counted; the offset is hash(session) mod n over the whole list, taken circularly', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `p:${i + 1}`);
    for (const session of ['ses_a', 'ses_b', 'ses_c']) {
      const listed = rotateIds(ids, session);
      const offset = sessionHash(session) % ids.length;
      expect(listed).toEqual(Array.from({ length: MAINT_LIST_MAX }, (_, i) => ids[(offset + i) % ids.length]));
      const notice = formatMaintenanceNotice('p', items(ids, []), session)!;
      expect(notice).toContain(`: 15 (${listed.join(', ')})`);
    }
  });

  test('identical inputs list identically; a candidate beyond the cap is listed for some session ID', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `p:${i + 1}`);
    expect(rotateIds(ids, 'ses_e6606cc3bffe4R24XdBP5nMGjR')).toEqual(rotateIds([...ids], 'ses_e6606cc3bffe4R24XdBP5nMGjR'));
    const beyond = new Set(ids.slice(MAINT_LIST_MAX));
    const sessions = Array.from({ length: 50 }, (_, i) => `ses_probe_${i}`);
    expect(sessions.some(session => rotateIds(ids, session).some(id => beyond.has(id)))).toBe(true);
    // Every item is reachable by rotation: the union over these sessions covers the whole list.
    expect(new Set(sessions.flatMap(session => rotateIds(ids, session))).size).toBe(ids.length);
  });

  test('one item is listed for every session; no session ID starts at the first item; fewer than ten are all listed', () => {
    expect(rotateIds(['p:1'], 'ses_a')).toEqual(['p:1']);
    expect(rotateIds(['p:1'], 'ses_b')).toEqual(['p:1']);
    expect(rotateIds(['p:1', 'p:2', 'p:3'], undefined)).toEqual(['p:1', 'p:2', 'p:3']);
    expect(new Set(rotateIds(['p:1', 'p:2', 'p:3'], 'ses_a'))).toEqual(new Set(['p:1', 'p:2', 'p:3']));
    expect(rotateIds([], 'ses_a')).toEqual([]);
  });
});

describe("CP-stm-119 C2 - the notice in state-manager's instructions", () => {
  const config = { ...CONFIG_DEFAULTS, state_update_agents: ['primary'] };
  const handler = (overrides: Record<string, unknown> = {}) => new SystemInstructionHandler(db, { ...config, ...overrides } as any);

  test('state-manager only, exact-adopted only, last after the other state-manager notices; the switch removes only the notice', () => {
    seed(db, 1);
    limit(2, { tags: null });
    const on = handler().getInstructions('state-manager', true, 'sm1')!;
    const notice = maintenanceNoticeFor(db, 'sm1')!;
    expect(notice).toContain('open to-dos unchanged for 30 days or more: 1 (p:1)');
    expect(notice).toContain('scoped without triggers: 1 (p:2)');
    expect(on.endsWith('\n\n' + notice)).toBe(true);
    expect(on.indexOf('## Maintenance')).toBeGreaterThan(on.indexOf('Your session ID: sm1'));
    expect(handler().getInstructions('principal-opus', false, 'p1') ?? '').not.toContain('## Maintenance');
    const off = handler({ maintenance_notice: false }).getInstructions('state-manager', true, 'sm1')!;
    expect(off).toBe(on.slice(0, on.length - notice.length - 2));
    db.exec("UPDATE project_meta SET value = 'pending' WHERE key = 'migration_status'");
    expect(handler().getInstructions('state-manager', true, 'sm9') ?? '').not.toContain('## Maintenance');
  });

  test('nothing eligible adds nothing', () => {
    seed(db, 1, { modified: RECENT });
    limit(2);
    expect(handler().getInstructions('state-manager', true, 'sm1')).not.toContain('## Maintenance');
  });

  test('frozen with the session snapshot: a handled item leaves new sessions, not the running one', () => {
    seed(db, 1);
    const h = handler();
    const first = h.getInstructions('state-manager', true, 'sm1')!;
    expect(first).toContain('(p:1)');
    db.exec("UPDATE state_entries SET modified_at = datetime('now') WHERE entry_id = 'p:1'"); // a handling line moves modified_at
    expect(h.getInstructions('state-manager', true, 'sm1')).toBe(first);
    expect(h.getInstructions('state-manager', true, 'sm2')).not.toContain('## Maintenance');
  });

  test('a failed read skips the notice, logs it, and the instructions are still returned', () => {
    seed(db, 1);
    const warn = spyOn(samsDebug, 'warn');
    try {
      db.exec('ALTER TABLE state_entries RENAME TO state_entries_moved');
      const text = handler().getInstructions('state-manager', true, 'sm1');
      expect(text).toContain('Your session ID: sm1');
      expect(text).not.toContain('## Maintenance');
      expect(warn.mock.calls.some(call => call[0] === 'system-instructions' && call[1] === 'Maintenance notice skipped (non-fatal)')).toBe(true);
    } finally {
      db.exec('ALTER TABLE state_entries_moved RENAME TO state_entries');
      warn.mockRestore();
    }
  });
});

describe('CP-stm-119 C3 - sams_status curation.maintenance', () => {
  test('local: the first ten in stable order, all counted, and the resolved switch; without a resolved config the switch is unknown', async () => {
    for (let n = 1; n <= 12; n++) seed(db, n, { modified: `2026-08-${String(n).padStart(2, '0')} 00:00:00` });
    limit(20, { tags: null });
    const deps = { readDb: db, federationDb: null, projectPath: 'C:/cp119-fixture', embeddingProvider: null };
    const off: any = (await getStatus({ ...deps, resolvedConfig: { ...CONFIG_DEFAULTS, maintenance_notice: false } }, {})).projects[0];
    expect(off.curation.maintenance).toEqual({
      todos: { count: 12, ids: Array.from({ length: 10 }, (_, i) => `p:${i + 1}`) },
      limits: { count: 1, ids: ['p:20'] },
      notice: false,
    });
    const on: any = (await getStatus({ ...deps, resolvedConfig: CONFIG_DEFAULTS }, {})).projects[0];
    expect(on.curation.maintenance.notice).toBe(true);
    const unknown: any = (await getStatus(deps, {})).projects[0];
    expect(unknown.curation.maintenance.notice).toBe('unknown');
  });

  test("foreign: that project's items in its display form; the switch is unknown there", async () => {
    const fed = federationFixture(), remote = fed.project('other', OTHER);
    try {
      seed(remote.db, 1, { id: `${OTHER}:1` });
      remote.db.close();
      const result: any = await getStatus({ readDb: db, federationDb: fed.fed, projectPath: 'C:/cp119-fixture', embeddingProvider: null,
        resolvedConfig: { ...CONFIG_DEFAULTS, maintenance_notice: true } }, { projects: ['other'] });
      expect(result.projects[0].curation.maintenance).toEqual({
        todos: { count: 1, ids: ['other:1'] }, limits: { count: 0, ids: [] }, notice: 'unknown' });
    } finally { Bun.gc(true); try { remote.db.close(); } catch { /* closed above */ } fed.close(); }
  });

  test('a kind whose read fails reports an error; the other kind and the other classes still report', async () => {
    seed(db, 1);
    limit(2, { tags: null });
    const original = db.prepare.bind(db);
    const prepare = spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes("WHERE type = 'todo'")) throw new Error('fixture to-do read failed');
      return original(sql);
    }) as any);
    try {
      const report = await getMaintenanceCandidates(db, { maintenanceNotice: true });
      expect(report.maintenance).toEqual({ todos: { error: 'fixture to-do read failed' }, limits: { count: 1, ids: ['p:2'] }, notice: true });
      expect(report.untagged_limits).toBe(1);
      expect(report.oversized).toEqual({ count: 0, items: [] });
    } finally { prepare.mockRestore(); }
  });
});

describe('CP-stm-119 T1-T3 and C5 - the texts the notice relies on, and their installation', () => {
  const templates = join(import.meta.dir, '..', '..', 'src', 'templates');
  const read = (...parts: string[]) => readFileSync(join(templates, ...parts), 'utf8').replace(/\r\n/g, '\n');
  test("state-manager.md's Maintenance section carries the proportion, skip and hold rules and names the status record", () => {
    const manager = read('agent', 'state-manager.md');
    for (const sentence of [
      "after your request's own work, keep up the upkeep nobody's request reaches.",
      'Then do the upkeep the request can carry, which may be none.',
      'propose a costly item instead of starting it.',
      // CP-stm-129 A3/A4 with session 5's overlay: the skip and hold rules now live in Cascade review's bounds, which
      // Maintenance calls; together they still name the result-now, read-only, own-work-only and hold cases.
      'Before starting each independent item, weigh its whole cost',
      'Do none when a bound in Cascade review stops upkeep.',
      'A request that is narrowed or urgent (the director needs the result now), and every request while project status says upkeep is on hold, still has its citers reviewed and its other checks made;',
      'These bounds, a read-only request and one that says to do only its own work also stop what you would add of your own accord: a phase cut, a derivation, upkeep.',
      'The notice lists again only its own kinds; upkeep you noticed is carried by your report alone, so read the entry for a director\'s recorded answer before proposing the same work again.',
      // The earlier pin ('Load `/sams-state-update` and follow …') had already been reworded on the base; this is the current sentence.
      'When you take on an item, load `/sams-state-update` and follow its `references/maintenance.md`;',
      "and its `maintenance` record: the items the Maintenance notice lists.",
    ]) expect(manager).toContain(sentence);
    expect(manager).not.toContain('the notice keeps listing it');
    expect(manager).not.toContain('As part of your standard operations, check for cognitive maintenance candidates:');
    expect(manager).toContain('A whole-project pass needs an explicit mandate.');
    expect(manager.match(/^Edited by: /gm)).toHaveLength(1);
  });
  test('the reference and the directors\' skill are installed; step 4 is upkeep, not an end-of-session review', () => {
    const reference = read('skills', 'sams-state-update', 'references', 'maintenance.md');
    expect(reference.startsWith('# Maintenance upkeep\n')).toBe(true);
    expect(reference).toContain('If project status says upkeep is on hold, do none');
    expect(reference).toContain('Do not merge entries as upkeep: report merge candidates.');
    const skill = read('skills', 'sams-state-update', 'SKILL.md');
    expect(skill).toContain('### Maintenance upkeep\n\nState-manager manages state between requests');
    expect(skill).toContain('4. **Upkeep**: state-manager handles maintenance upkeep itself after its requests (Maintenance upkeep, above).');
    expect(skill).not.toContain('maintenance pass**: Review all entries');
    expect(skill.indexOf('### Maintenance upkeep')).toBeLessThan(skill.indexOf('4. **Upkeep**'));
    expect(skill.match(/^Edited by: /gm)).toHaveLength(1);
    expect(TEMPLATE_MANIFEST).toContainEqual({ source: 'skills/sams-state-update/references/maintenance.md',
      target: 'skills/sams-state-update/references/maintenance.md' });
  });
  test('CP-stm-131: the evolving-state reference carries its heading and its limits, and state-manager calls it by name', () => {
    const reference = read('skills', 'sams-state-update', 'references', 'evolving-state.md');
    expect(reference.startsWith('# Evolving state\n')).toBe(true);
    expect(reference).toContain("A derivation never changes a decision, a limit's terms, what the status commits a front to or another project's entries, moves nothing into what waits on the user and merges nothing: limits you already hold.");
    expect(reference.match(/^Edited by: /gm)).toHaveLength(1);
    expect(read('agent', 'state-manager.md')).toContain('load `/sams-state-update` and follow its `references/evolving-state.md` before you write any of it.');
  });
});

describe('CP-stm-119 C4 - maintenance_notice configuration', () => {
  function resolved(global: Record<string, unknown> | null, project: Record<string, unknown> | null) {
    const dir = createIsolatedTestDir('cp119-config');
    mkdirSync(join(dir, 'opencode'), { recursive: true });
    if (global) writeFileSync(join(dir, 'opencode', 'sams.json'), JSON.stringify(global));
    if (project) writeFileSync(join(dir, 'sams.json'), JSON.stringify(project));
    return resolveConfig(dir, { ...process.env, XDG_CONFIG_HOME: dir, OPENCODE_CONFIG_DIR: '' }).maintenance_notice;
  }
  test('defaults to true; the project layer overrides the global one, like repair_offers; a non-boolean keeps the layer below', () => {
    expect(CONFIG_DEFAULTS.maintenance_notice).toBe(true);
    expect(resolved(null, null)).toBe(true);
    expect(resolved({ maintenance_notice: false }, null)).toBe(false);
    expect(resolved({ maintenance_notice: false }, { maintenance_notice: true })).toBe(true);
    expect(resolved(null, { maintenance_notice: false })).toBe(false);
    expect(resolved({ maintenance_notice: false }, { maintenance_notice: 'no' })).toBe(false);
  });
});
