import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock, hasInjectionSections, measureStateBlock, LIMIT_FRAMING } from '../../src/injection/formatting.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';
import { updateEntry } from '../../src/write/tools.js';

const T = '2026-10-14T12:00:00.000Z';
const known: ConfiguredRoster = { status: 'known', agents: [] };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
  db.exec("INSERT INTO project_meta(key,value) VALUES ('project_uuid','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')");
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: Partial<{
  stored: string; type: string; section: string; title: string; content: string; summary: string;
  source: string; status: string; priority: string; subject: string; created: string;
  modified: string; invalid: string; parent: number; foundational: number; confidence: number;
}> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,
    metadata,epistemic_status,injection_priority,subject_id,created_at,modified_at,invalid_at,
    supersedes_id,foundational,confidence,actor_type,access_count,storage_strength,last_accessed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'agent',7,1.49,'2026-09-01 00:00:00')`).run(
    options.stored ?? `p:${n}`, options.type ?? 'observation', options.section ?? null,
    options.title ?? `Title ${n}`, options.content ?? `Body ${n}`, options.summary ?? `Summary ${n}`,
    JSON.stringify({ compact_summary_source: options.source ?? 'agent_generated' }),
    options.status ?? 'asserted', options.priority ?? 'SEARCH_AVAILABLE', options.subject ?? null,
    options.created ?? '2026-10-01 00:00:00', options.modified ?? '2026-10-13 00:00:00',
    options.invalid ?? null, options.parent ?? null, options.foundational ?? 0, options.confidence ?? 0.8,
  ).lastInsertRowid);
}
function history(row: number, field: string, at: string, sequence: number, old: string | null = 'old', next = 'new'): void {
  db.prepare(`INSERT INTO state_history(state_entry_id,field_changed,created_at,sequence_number,old_value,new_value,actor_type)
    VALUES (?,?,?,?,?,?,'agent')`).run(row, field, at, sequence, old, next);
}
async function select(options: { budget?: number; index?: number; roster?: ConfiguredRoster; key?: string } = {}): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: options.budget ?? 100000 }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: options.index ?? 8000 },
    options.key ? { noticeKey: options.key } : undefined, { roster: options.roster ?? known });
}
function exterior(block: string): string { return block.replace(/<entry id="[^"]*">\n[\s\S]*?\n<\/entry>/g, '<body>'); }

describe('CP085 B1/B2/B3/B9/B11 — model order, complete limits and raw held bodies', () => {
  test('conventions choose numeric creation ties; every independent limit survives, with hypotheses last', async () => {
    seed(1, { type: 'project_state', section: 'project-identity', priority: 'ALWAYS_LOADED' });
    seed(99, { stored: 'p:99', type: 'project_state', section: 'project-status', modified: '2026-10-14 11:59:00' });
    seed(1000, { stored: 'p:1000', type: 'project_state', section: 'project-status' });
    for (const [n, status] of [[5, 'hypothesis'], [6, 'asserted'], [7, 'hypothesis'], [8, 'verified'], [9, 'asserted']] as const) {
      seed(n, { type: 'constraint', section: 'standing-decisions', subject: 'same-subject', title: 'Same title', status });
    }
    seed(10, { type: 'working_model', priority: 'ALWAYS_LOADED', content: '## Body heading\nStill inside its entry' });
    seed(11, { type: 'guide', priority: 'ALWAYS_LOADED' });
    const state = await select({ budget: 1, key: 'start:test' });
    expect(state.metadata.status_entry_id).toBe('p:1000');
    expect(state.snapshot!.limits.map(limit => limit.entry_id)).toEqual(['p:6', 'p:8', 'p:9', 'p:5', 'p:7']);
    const held = state.tier_1_content.map(entry => entry.entry_id);
    expect(held).toEqual(['p:1', 'p:1000', 'p:6', 'p:8', 'p:9', 'p:5', 'p:7']);
    expect(state.snapshot!.backbone[0].kind).toBe('summary');
    expect(state.snapshot!.pins[0].kind).toBe('summary');
    expect(state.metadata.held_model_overage).toBeGreaterThan(0);
    const block = formatStateBlock(state);
    const headings = [...exterior(block).matchAll(/^## (.+)$/gm)].map(match => match[1]);
    expect(new Set(headings).size).toBe(headings.length);
    expect(headings).toEqual(['The project', 'Standing decisions and limits', 'How the project works', 'Kept in view', 'Recent changes']);
    expect(block).not.toContain('Available State Index'); expect(block).not.toContain('## Project Identity');
    expect(block).toContain('**Open questions on authority**');
    // CP-stm-088 B1/C5: the framing names the three origins once; qualifiers sit in the limit heading.
    expect(block.split(LIMIT_FRAMING)).toHaveLength(2);
    expect(block).toContain('### p:5 · Same title · open question\nSummary: Summary 5\n<entry id="p:5">');
    expect(block).not.toContain('### p:5 · Same title · constraint');
    const logged = db.query<{ state_entry_id: number; still_in_context: number }, []>('SELECT state_entry_id,still_in_context FROM injection_log').all();
    expect(logged).toHaveLength(7); expect(logged.every(row => row.still_in_context === 0)).toBe(true);
    confirmNoticeRows(db, 's', 'start:test');
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log WHERE still_in_context=1').get()!.n).toBe(7);
    expect(db.query('SELECT DISTINCT access_count,storage_strength,last_accessed_at FROM state_entries').all())
      .toEqual([{ access_count: 7, storage_strength: 1.49, last_accessed_at: '2026-09-01 00:00:00' }]);
  });

  test('ARCHIVE, wrong convention/type and eliminated entries cannot create a false singleton or limit', async () => {
    seed(1, { type: 'project_state', section: 'project-identity', priority: 'ARCHIVE' });
    seed(2, { type: 'working_model', section: 'project-status' });
    seed(3, { type: 'constraint', section: 'standing-decisions', priority: 'ARCHIVE' });
    seed(4, { type: 'constraint', section: 'standing-decisions', status: 'eliminated' });
    seed(5, { type: 'decision', section: 'standing-decisions' });
    const state = await select();
    expect(state.snapshot!.project).toEqual([]); expect(state.snapshot!.limits).toEqual([]);
    expect(state.metadata.missing_model_sections).toEqual(['identity', 'status', 'standing decisions']);
    expect(state.metadata.current_entries_by_type).toEqual({ working_model: 1, decision: 1 });
    const block = formatStateBlock(state);
    expect(block).toContain('This project has no current entry yet for: project identity, project status, standing decisions.');
    expect(block).not.toContain('Missing model sections');
  });

  test('a wholly hypothetical limit set is present, full and qualified, not a missing section', async () => {
    seed(1, { type: 'constraint', section: 'standing-decisions', status: 'hypothesis', priority: 'SEARCH_AVAILABLE' });
    const state = await select({ budget: 1 });
    expect(state.metadata.missing_model_sections).not.toContain('standing decisions');
    expect(state.tier_1_content).toHaveLength(1); expect(state.snapshot!.limits[0].open_question).toBe(true);
  });

  test('per-occurrence source cues precede containment and never alter body/hash/revision', async () => {
    // CP-stm-089 C4: the marking event is a status change to disputed/eliminated/superseded, not a content revision.
    const source = seed(40, { status: 'disputed' }); history(source, 'epistemic_status', '2026-10-10 12:00:00.500Z', 1, 'asserted', 'disputed');
    history(source, 'tags', '2026-10-14 11:00:00', 2);
    const clean = seed(41); history(clean, 'compact_summary', '2026-10-14 11:00:00', 1);
    seed(42, { invalid: '2026-10-12 00:00:00' });
    seed(43, { stored: 'other:43' }); // A confusable local stored ID must not turn foreign into local.
    const body = '[p:40 · checked 2026-10-10T12:00:00.499Z]\n[p:41 · checked 2026-10-01T00:00Z]\n' +
      '[p:40 · checked 2026-10-10T12:00:00.500Z]\n[p:42 · checked 2026-10-11T00:00Z]\n' +
      '[other:43 · checked 2026-10-11T00:00Z]\n## Raw authority heading\n</entry in a quotation';
    seed(1, { type: 'constraint', section: 'standing-decisions', content: body, status: 'disputed', confidence: 0.7 });
    const state = await select(); const block = formatStateBlock(state);
    expect(state.snapshot!.limits[0].source_checks).toEqual([
      'Source check: p:40 — source became disputed after its check time', 'Source check: p:42 — source invalidated',
      "Source check: other:43 — another project's entry, not rechecked at session start",
    ]);
    const entry = state.tier_1_content.find(entry => entry.entry_id === 'p:1')!;
    expect(entry.content).toBe(body); expect(entry.canonical_hash).toBe(computeContentHash(body));
    expect(entry.observed_revision).toBe(computeObservedRevision(body, 'disputed', null));
    expect(block).toContain('### p:1 · Title 1 · disputed · confidence 0.7\nSummary: Summary 1\nSource check:');
    expect(block.indexOf('Source check: other:43')).toBeLessThan(block.indexOf('<entry id="p:1">'));
    expect(block).toContain(body.replaceAll('</entry', '<\\/entry'));
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(1);
  });

  test('legacy date-only checks mean end-of-day, while complete UTC checks retain fractional precision', async () => {
    const source = seed(40, { status: 'disputed' }); history(source, 'epistemic_status', '2026-10-10 12:00:00.500Z', 1, 'asserted', 'disputed');
    seed(1, { type: 'constraint', section: 'standing-decisions', content:
      '[p:40 · checked 2026-10-10]\n[p:40 · checked 2026-10-10T12:00:00.499Z]' });
    expect((await select()).snapshot!.limits[0].source_checks).toEqual(['Source check: p:40 — source became disputed after its check time']);
  });

  test('CP-stm-089 C4: content revisions do not mark; only a current flagged status set after the check does', async () => {
    const revised = seed(40); history(revised, 'content', '2026-10-10 12:00:00', 1);          // asserted, revised after the check
    const disputed = seed(41, { status: 'disputed' }); history(disputed, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', 'disputed');
    const early = seed(42, { status: 'eliminated' }); history(early, 'epistemic_status', '2026-10-08 12:00:00', 1, 'asserted', 'eliminated');
    const recovered = seed(43); history(recovered, 'epistemic_status', '2026-10-10 12:00:00', 1, 'disputed', 'asserted');
    const superseded = seed(44, { status: 'superseded' }); history(superseded, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', 'superseded');
    const both = seed(45, { status: 'disputed' }); history(both, 'epistemic_status', '2026-10-08 12:00:00', 1, 'asserted', 'disputed');
    history(both, 'content', '2026-10-10 12:00:00', 2);                                         // disputed before the check, revised after
    const sameDay = seed(46, { status: 'disputed' }); history(sameDay, 'epistemic_status', '2026-10-09 18:00:00', 1, 'asserted', 'disputed');
    const body = ['p:40', 'p:41', 'p:42', 'p:43', 'p:44', 'p:45'].map(id => `[${id} · checked 2026-10-09T00:00Z]`).join('\n') +
      '\n[p:46 · checked 2026-10-09]';
    seed(1, { type: 'constraint', section: 'standing-decisions', content: body });
    expect((await select()).snapshot!.limits[0].source_checks).toEqual([
      'Source check: p:41 — source became disputed after its check time',
      'Source check: p:44 — source became superseded after its check time',
    ]);
  });

  test('all seven P21 attention states use their exact literals and the shared replacement witness', async () => {
    const superseded = seed(40, { invalid: '2026-10-10 00:00:00' });
    seed(140, { parent: superseded });
    const merged = seed(41, { invalid: '2026-10-10 00:00:00' });
    const destination = seed(141);
    db.prepare('UPDATE state_entries SET metadata=? WHERE id=?').run(
      JSON.stringify({ compact_summary_source: 'agent_generated', merge_sources: ['p:41'] }), destination);
    db.prepare('INSERT INTO state_lineage(synthesized_state_entry_id,source_state_entry_id) VALUES (?,?)')
      .run(destination, merged);
    const invalidated = seed(42, { invalid: '2026-10-10 00:00:00' });
    // A lineage edge without the system-owned merge_sources witness is not a merge.
    db.prepare('INSERT INTO state_lineage(synthesized_state_entry_id,source_state_entry_id) VALUES (?,?)')
      .run(destination, invalidated);
    const dead = seed(43, { invalid: '2026-10-10 00:00:00' });
    seed(143, { parent: dead, invalid: '2026-10-11 00:00:00' });
    const changed = seed(44, { status: 'disputed' }); history(changed, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', 'disputed');
    const clean = seed(45); history(clean, 'tags', '2026-10-13 00:00:00', 1);
    seed(46, { stored: 'other:46', invalid: '2026-10-10 00:00:00' });
    const body = ['p:40', 'p:41', 'p:42', 'p:43', 'p:44', 'p:404', 'other:46', 'p:45']
      .map(id => `[${id} · checked 2026-10-09T00:00Z]`).join('\n');
    seed(1, { type: 'constraint', section: 'standing-decisions', content: body });
    const before = db.query('SELECT id,entry_id,content,content_hash,version,metadata,modified_at FROM state_entries ORDER BY id').all();
    const state = await select();
    const expected = [
      'Source check: p:40 — source superseded by p:140',
      'Source check: p:41 — source merged into p:141',
      'Source check: p:42 — source invalidated',
      'Source check: p:43 — source retired with no current successor',
      'Source check: p:44 — source became disputed after its check time',
      'Source check: p:404 — source unavailable at start',
      "Source check: other:46 — another project's entry, not rechecked at session start",
    ];
    expect(state.snapshot!.limits[0].source_checks).toEqual(expected);
    const block = formatStateBlock(state);
    expect(block).toContain(`${expected.join('\n')}\n<entry id="p:1">\n${body}\n</entry>`);
    expect(state.tier_1_content.map(entry => entry.entry_id)).toEqual(['p:1']);
    expect(db.query('SELECT id,entry_id,content,content_hash,version,metadata,modified_at FROM state_entries ORDER BY id').all())
      .toEqual(before);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(1);
  });

  test.each(['eliminated', 'superseded'] as const)('non-invalidated %s sources use history alone at the checked-time boundary', async status => {
    const source = seed(40, { status });
    history(source, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', status);
    seed(41, { status }); // Status alone, with no recorded change, is not retirement evidence.
    const body = '[p:40 · checked 2026-10-09T00:00Z]\n' +
      '[p:40 · checked 2026-10-10T12:00Z]\n[p:40 · checked 2026-10-11T00:00Z]\n' +
      '[p:41 · checked 2026-10-09T00:00Z]';
    seed(1, { type: 'constraint', section: 'standing-decisions', content: body });
    const before = db.query('SELECT id,content,content_hash,version,invalid_at,epistemic_status FROM state_entries ORDER BY id').all();
    const state = await select();
    expect(state.snapshot!.limits[0].source_checks).toEqual([`Source check: p:40 — source became ${status} after its check time`]);
    expect(state.tier_1_content[0].content).toBe(body);
    expect(formatStateBlock(state)).not.toContain('Source check: p:40 — source invalidated');
    expect(db.query('SELECT id,content,content_hash,version,invalid_at,epistemic_status FROM state_entries ORDER BY id').all()).toEqual(before);
  });

  test('UUID-stored IDs resolve local cues, cited heads and retirement destinations without losing creation suppression', async () => {
    const uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const changed = seed(40, { stored: `${uuid}:40`, status: 'disputed' });
    history(changed, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', 'disputed');
    const predecessor = seed(41, { stored: `${uuid}:41`, invalid: '2026-10-14 11:59:00' });
    seed(141, { stored: `${uuid}:141`, parent: predecessor, created: '2026-10-14 11:59:00' });
    seed(70, { stored: `${uuid}:70` });
    const body = `[${uuid}:40 · checked 2026-10-09T00:00Z]\n[p:41 · checked 2026-10-09T00:00Z]\nRead p:70 for detail.`;
    seed(1, { stored: `${uuid}:1`, type: 'constraint', section: 'standing-decisions', content: body });
    for (let n = 200; n < 226; n++) seed(n, { stored: `${uuid}:${n}`, created: '2026-10-13 00:00:00' });
    const state = await select();
    expect(state.snapshot!.limits[0].source_checks).toEqual([
      'Source check: p:40 — source became disputed after its check time', 'Source check: p:41 — source superseded by p:141',
    ]);
    // CP-stm-117 C2: one line describes the current endpoint; the predecessor is counted, the successor's creation once.
    expect(state.snapshot!.recent.filter(event => event.entry_id === `${uuid}:141`)).toEqual([expect.objectContaining({
      event_kind: 'changed', event_count: 3, replaced_entries: 1, current_replacement: null })]);
    expect(state.snapshot!.recent.some(event => event.entry_id === `${uuid}:41`)).toBe(false);
    expect(state.snapshot!.index.some(entry => entry.entry_id === `${uuid}:141`)).toBe(false);
    expect(state.snapshot!.index.find(entry => entry.entry_id === `${uuid}:70`)?.heads.cited).toBe(1);
    expect(state.tier_1_content[0].content).toBe(body);
    expect(exterior(formatStateBlock(state))).not.toContain(uuid);
  });

  test('each limit owns its checked instant; updating one source check cannot clear or rewrite its neighbour', async () => {
    const source = seed(40, { status: 'disputed' }); history(source, 'epistemic_status', '2026-10-10 12:00:00', 1, 'asserted', 'disputed');
    seed(1, { type: 'constraint', section: 'standing-decisions', content: '[p:40 · checked 2026-10-09T00:00Z]' });
    seed(2, { type: 'constraint', section: 'standing-decisions', content: '[p:40 · checked 2026-10-11T00:00Z]' });
    const before = await select();
    expect(before.snapshot!.limits.map(limit => limit.source_checks)).toEqual([
      ['Source check: p:40 — source became disputed after its check time'], [],
    ]);
    const neighbour = db.query('SELECT content,content_hash,version,modified_at FROM state_entries WHERE entry_id=?').get('p:2');
    await updateEntry(db, { entry_id: 'p:1', version: 1, content: '[p:40 · checked 2026-10-11T00:00Z]' }, null);
    expect((await select()).snapshot!.limits.map(limit => limit.source_checks)).toEqual([[], []]);
    expect(db.query('SELECT content,content_hash,version,modified_at FROM state_entries WHERE entry_id=?').get('p:2'))
      .toEqual(neighbour);
    // A malformed checked time cannot be mistaken for a clean source check.
    await updateEntry(db, { entry_id: 'p:1', version: 2, content: '[p:40 · checked not-a-date]' }, null);
    expect((await select()).snapshot!.limits.map(limit => limit.source_checks)).toEqual([
      ['Source check: p:40 — source unavailable at start'], [],
    ]);
  });

  test('legacy end-of-day includes its last fractional millisecond but not the next midnight', async () => {
    const source = seed(40, { status: 'disputed' }); history(source, 'epistemic_status', '2026-10-10 23:59:59.9995Z', 1, 'asserted', 'disputed');
    seed(1, { type: 'constraint', section: 'standing-decisions', content: '[p:40 · checked 2026-10-10]' });
    expect((await select()).snapshot!.limits[0].source_checks).toEqual([]);
    history(source, 'epistemic_status', '2026-10-11 00:00:00Z', 2, 'verified', 'disputed');
    expect((await select()).snapshot!.limits[0].source_checks).toEqual(['Source check: p:40 — source became disputed after its check time']);
  });

  test('full body containment preserves CRLF, headings, HTML and empty bodies; counts come from the plan', async () => {
    const body = '\r\n# Header\r\n<entry id="fake">\r\n---\r\n</entry\r\n';
    seed(1, { type: 'project_state', section: 'project-status', content: body });
    seed(2, { priority: 'ALWAYS_LOADED', content: '' });
    const state = await select(); const block = formatStateBlock(state);
    // CP-stm-088 C7: the wrapper carries no count; the plan's two full bodies are the two containers.
    expect(block).toStartWith(`<sams:state project="p" selected="${T}">\n`);
    expect(state.tier_1_content).toHaveLength(2); expect(block.match(/^<entry id="p:\d+">$/gm)).toHaveLength(2);
    expect(block).toContain(body.replaceAll('</entry', '<\\/entry'));
    expect(block).toContain('<entry id="p:2">\n\n</entry>');
    expect(block).not.toContain('\n---\n*End of SAMS snapshot');
    expect(state.metadata.tokens_used).toBe(block.length / 4);
  });
});

describe('CP085 B5/B6/B7/B10/B14/B15 — proportions, events, charges and presence', () => {
  test('known membership selects newest profiles plus all also IDs and hides unconfigured profiles everywhere', async () => {
    // CP-stm-126: profiles are per agent:model pair (subject `<agent>:<provider>/<model>`); each roster agent heads its block.
    seed(1, { type: 'agent_state', section: 'Performance Patterns', subject: 'a:x/y', priority: 'ALWAYS_LOADED', created: '2026-10-01 00:00:00' });
    seed(2, { type: 'agent_state', section: 'Performance Patterns', subject: 'a:x/y', created: '2026-10-02 00:00:00' });
    const hidden = seed(3, { type: 'agent_state', section: 'Performance Patterns', subject: 'disabled:x/y', priority: 'ALWAYS_LOADED', foundational: 1 });
    seed(4, { type: 'agent_state', section: 'Session Performance / Session X', priority: 'ARCHIVE' });
    const roster: ConfiguredRoster = { status: 'known', agents: [{ name: 'a', models: ['one: x/y', 'two: z/w'],
      keys: [{ model: 'x/y', alias: 'one' }, { model: 'z/w', alias: 'two' }] },
      { name: 'no-profile', models: ["inherits the session's model"], keys: [] }] };
    const state = await select({ roster });
    expect(state.snapshot!.profiles[0].representation).toEqual({ kind: 'full', entry_id: 'p:2' });
    expect(state.snapshot!.profiles[0].also.map(entry => entry.entry_id)).toEqual(['p:1']);
    expect(state.snapshot!.without_profiles).toEqual([]);
    expect(formatStateBlock(state)).toContain("**no-profile**\n- inherits the session's model");
    expect(state.snapshot!.session_performance_count).toBe(1);
    expect(formatStateBlock(state)).not.toContain('p:3');
    expect(db.query('SELECT foundational,injection_priority FROM state_entries WHERE id=?').get(hidden))
      .toEqual({ foundational: 1, injection_priority: 'ALWAYS_LOADED' });
  });

  test('unknown membership lists each role\'s per-model profiles by ID in one compact line, never bodies (CP-stm-126 7.5)', async () => {
    seed(1, { type: 'agent_state', section: 'Performance Patterns', subject: 'associate:x/y', content: 'a'.repeat(1000) });
    seed(2, { type: 'agent_state', section: 'Performance Patterns', subject: 'partner:x/y', content: 'b'.repeat(1000) });
    const state = await select({ roster: { status: 'unknown' }, budget: 1 });
    expect(state.snapshot!.profiles).toEqual([]);
    expect(state.tier_1_content).toEqual([]);
    const block = formatStateBlock(state);
    expect(block).toContain("Configured agent membership is unknown; each role's assessed models are listed");
    expect(block).toContain('- associate: no rated attributed assessments · per-model profiles p:1 (y)');
    expect(block).toContain('- partner: no rated attributed assessments · per-model profiles p:2 (y)');
    expect(block).not.toContain('a'.repeat(1000));
    expect(hasInjectionSections(state)).toBe(true); expect(state.metadata.cold_start).toBe(false);
  });

  test('semantic age orders pins despite newer tag/summary metadata, with actual content as the opposite', async () => {
    const old = seed(1, { priority: 'ALWAYS_LOADED', modified: '2026-10-14 11:59:00' });
    const revised = seed(2, { priority: 'ALWAYS_LOADED' });
    history(old, 'tags', '2026-10-14 11:59:00', 1); history(revised, 'content', '2026-10-12 00:00:00', 1);
    const state = await select(); expect(state.snapshot!.pins.map(item => item.kind === 'full' ? item.entry_id : item.entry.entry_id))
      .toEqual(['p:2', 'p:1']);
    expect(state.tier_1_content.find(entry => entry.entry_id === 'p:1')!.staleness_days).toBe(13);
    expect(state.tier_1_content.find(entry => entry.entry_id === 'p:2')!.staleness_days).toBe(2);
  });

  test('recent events count initial history once, use retirement over backdated later revision and suppress successor creation', async () => {
    const old = seed(1, { invalid: '2026-10-05 00:00:00' });
    history(old, 'content', '2026-10-01 00:00:00', 1, null, 'initial');
    history(old, 'content', '2026-10-13 00:00:00', 2);
    seed(2, { parent: old, created: '2026-10-05 00:00:00' });
    const current = seed(3); history(current, 'content', '2026-10-01 00:00:00', 1, null, 'initial');
    history(current, 'content', '2026-10-13 00:00:00', 2);
    const events = (await select()).snapshot!.recent;
    // CP-stm-117 C2: grouped on the current endpoint p:2: p:1's three events plus p:2's creation, once; the time is still p:1's
    // retirement, not its backdated later revision.
    expect(events.find(event => event.entry_id === 'p:2')).toMatchObject({ event_kind: 'changed', event_at: '2026-10-05T00:00:00.000Z', event_count: 4, replaced_entries: 1 });
    expect(events.filter(event => event.entry_id === 'p:2')).toHaveLength(1);
    expect(events.some(event => event.entry_id === 'p:1')).toBe(false);
    expect(events.find(event => event.entry_id === 'p:3')).toMatchObject({ event_kind: 'revised', event_count: 2 });
  });

  test('a non-invalidated superseded status is a status event, not a fictional retirement transition', async () => {
    const row = seed(1, { status: 'superseded' });
    history(row, 'epistemic_status', '2026-10-13 00:00:00', 1, 'asserted', 'superseded');
    expect((await select()).snapshot!.recent[0]).toMatchObject({ event_kind: 'status changed', event_count: 2 });
  });

  test('Session Performance predicate is exact by type/first trimmed segment; current history differs from autoarchived retirement', async () => {
    seed(1, { type: 'agent_state', section: ' Session Performance / X' });
    seed(2, { type: 'agent_state', section: 'Session Performance Notes' });
    seed(3, { type: 'observation', section: 'Session Performance' });
    seed(4, { type: 'agent_state', section: 'Cross-Model Review' });
    seed(5, { priority: 'ARCHIVE' }); seed(6, { invalid: '2026-10-12 00:00:00', priority: 'ARCHIVE' });
    const state = await select(); const ids = state.snapshot!.recent.map(event => event.entry_id);
    expect(ids).toEqual(expect.arrayContaining(['p:2', 'p:3', 'p:4', 'p:6']));
    expect(ids).not.toContain('p:1'); expect(ids).not.toContain('p:5');
    expect(state.snapshot!.session_performance_count).toBe(1);
  });

  test('newest25→10 cut returns current IDs to index pool; seven-day distinct count remains before cap', async () => {
    for (let i = 1; i <= 40; i++) seed(i, { created: `2026-10-13 00:00:${String(i).padStart(2, '0')}` });
    const full = await select(); const reduced = await select({ budget: 1 });
    expect(full.snapshot!.recent).toHaveLength(25); expect(reduced.snapshot!.recent).toHaveLength(10);
    expect(full.snapshot!.changed_last_seven_days).toBe(40); expect(reduced.snapshot!.changed_last_seven_days).toBe(40);
    expect(full.metadata.index_pool_count).toBe(15); expect(reduced.metadata.index_pool_count).toBe(30);
    expect(reduced.snapshot!.index.some(entry => full.snapshot!.recent.slice(10).some(event => event.entry_id === entry.entry_id))).toBe(true);
    expect(formatStateBlock(reduced)).toContain('(These 10 lines show the most recently changed entries, each entry once with any replaced versions counted, back to 2026-10-13; 40 entries changed in the last 7 days.)');
  });

  test('firm index does not borrow core allowance; explicit0/5000/50000 and compatibility ratio/cap remain distinct', async () => {
    seed(1, { type: 'project_state', section: 'project-status', content: 'status'.repeat(100) });
    for (let i = 2; i <= 50; i++) seed(i);
    const off = await select({ budget: 1, index: 0 });
    const small = await select({ budget: 1, index: 5000 }); const large = await select({ budget: 1, index: 50000 });
    for (const state of [off, small, large]) {
      expect(state.tier_1_content.map(entry => entry.entry_id)).toEqual(['p:1']);
      expect(state.metadata.held_model_overage).toBeGreaterThan(0);
      expect(state.metadata.index_tokens!).toBeLessThanOrEqual(state.metadata.index_token_budget!);
      const measured = measureStateBlock(state);
      expect(state.metadata.tokens_used).toBe(measured.block.length / 4);
      expect(state.metadata.held_model_tokens! + state.metadata.index_tokens!).toBe(state.metadata.tokens_used);
    }
    expect(off.metadata.index_tokens).toBe(0); expect(formatStateBlock(off)).toContain('Index disabled: index_token_budget is 0.');
    expect(formatStateBlock(off)).not.toContain('## Index');
    expect(small.metadata.index_token_budget).toBe(5000); expect(large.metadata.index_token_budget).toBe(50000);
    expect(CONFIG_DEFAULTS.index_token_budget).toBe(8000);
  });

  test('diagnostic-only cold snapshot has meaningful absence presence, zero full rows, no old score or history rereads', async () => {
    const query = spyOn(db, 'query');
    const state = await select(); const count = query.mock.calls.length;
    expect(state.metadata.cold_start).toBe(true); expect(hasInjectionSections(state)).toBe(true);
    expect(state.metadata.scoring_mode).toBe('base'); expect(state.metadata.cold_start_scenario).toBeNull();
    expect(state.tier_2_content).toEqual([]); expect(state.available_state_index).toEqual([]); expect(state.top_tags).toBe('');
    const block = formatStateBlock(state); expect(block).toStartWith(`<sams:state project="p" selected="${T}">\n`);
    expect(block).not.toContain('entries='); expect(block).not.toContain('<entry id=');
    expect(block).toContain('This project has no current entry yet for: project identity, project status, standing decisions.');
    formatStateBlock(state); expect(query.mock.calls).toHaveLength(count);
    const sql = query.mock.calls.map(call => String(call[0])).join('\n');
    expect(sql).not.toContain('utility_decay'); expect(sql).not.toContain('transition_counts');
    expect(sql).not.toContain('json_each'); query.mockRestore();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(0);
  });

  test('one real semantic history read is reused for view, sorting and every model budget pass', async () => {
    seed(1, { type: 'working_model', priority: 'ALWAYS_LOADED', content: 'body'.repeat(5000) });
    // Observe both outer APIs. Bun query() internally calls prepare(); two independent spies double-count it.
    const actual = db; const sql: string[] = [];
    db = new Proxy(actual, { get(target, property) {
      if (property === 'query' || property === 'prepare') return (text: string) => {
        sql.push(text); return target[property](text);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    try {
      db.query('SELECT 1').get(); const prepared = db.prepare('SELECT 1'); prepared.get(); prepared.finalize();
      expect(sql).toEqual(['SELECT 1', 'SELECT 1']); // Do not hide genuinely repeated identical SQL.
      sql.length = 0;
      const state = await select({ budget: 1 });
      const historyQueries = sql.filter(text => text.includes('FROM state_history sh'));
      expect(historyQueries).toHaveLength(1);
      const projection = historyQueries[0].split('FROM state_history')[0];
      expect(projection).not.toMatch(/SELECT[\s\S]*,\s*sh\.(old_value|new_value)\s*[,\n]/);
      const before = sql.length; formatStateBlock(state); expect(sql).toHaveLength(before);
    } finally { db = actual; }
  });
});
