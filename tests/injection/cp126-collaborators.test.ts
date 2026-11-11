/**
 * CP-stm-126 T4 (sufficiency fixtures), T5 (predecessor presentation) and T7 (session start) through the real
 * composer (getContext → composeSessionStart → formatStateBlock). Each fixture has its confusable opposite.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ConfiguredAgent, ConfiguredRoster, InjectionState } from '../../src/types.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { observeStartFit } from '../../src/injection/start-fit.js';
import { CONFIG_DEFAULTS, resolveConfig, type ModelPredecessors } from '../../src/plugin/config.js';
import { acquireConfiguredRoster } from '../../src/host/v2/roster.js';
import { createCp126Db } from '../fixtures/cp126.js';
import { readAttributedAssessments, selectCollaborators } from '../../src/injection/collaborators.js';
import type { SnapshotData } from '../../src/injection/snapshot-data.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { cleanupDb } from '../fixtures/test-helpers.js';

const T = '2026-11-08T12:00:00.000Z';
const SOL = 'openai/gpt-6.1-sol', SOL0 = 'openai/gpt-6-sol', FLASH = 'opencode-go/deepseek-v4.1-flash', PRO = 'opencode-go/deepseek-v4-pro';
const SEED: ModelPredecessors = { associate: { [SOL]: SOL0, [FLASH]: PRO } };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T));
  db = createCp126Db(['s', ...Array.from({ length: 12 }, (_, i) => `dir${i + 1}`)]);
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

/** One attributed row whose stored inputs match it (CP §4.3). */
function assess(agent: string, director: string, created: string, model: string | null, options: { rating?: string | null;
  task?: string; basis?: string } = {}): number {
  const basis = options.basis ?? (model ? 'named' : 'unknown');
  const evidence = JSON.stringify({ v: 1, inputs: { agent_id: agent, session_id: director, assessed_session_id: 'ses_x', created_at: created },
    scope: { kind: 'named', session: 'ses_x' }, as_of: 0, models: {}, variants: {} });
  return Number(db.query(`INSERT INTO session_agents (session_id, agent_id, task_type, quality_rating, created_at, assessed_session_id,
    model, model_basis, model_evidence) VALUES (?,?,?,?,?,'ses_x',?,?,?)`).run(director, agent, options.task ?? 'review',
    options.rating === undefined ? 'high' : options.rating, created, model, basis, evidence).lastInsertRowid);
}
/** n occasions: one row per director session per day, starting 2026-11-01. */
function occasions(n: number, agent: string, model: string, task = (i: number) => `task-${i}`): void {
  for (let i = 0; i < n; i++) assess(agent, `dir${(i % 12) + 1}`, `2026-10-${String(10 + i).padStart(2, '0')} 10:00:00`, model, { task: task(i) });
}
function profile(n: number, subject: string, title: string, created = '2026-10-01 00:00:00'): void {
  db.query(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,subject_type,subject_id,actor_type,
    epistemic_status,injection_priority,created_at,modified_at) VALUES (?, 'agent_state','Performance Patterns',?,?,?,'agent',?,'agent',
    'asserted','SEARCH_AVAILABLE',?,?)`).run(`p:${n}`, title, `${title} body`, `${title} summary`, subject, created, created);
}
const agent = (name: string, ...keys: Array<string | { model: string; alias?: string; variant?: string }>): ConfiguredAgent =>
  ({ name, models: keys.map(key => typeof key === 'string' ? key : key.model), keys: keys.map(key => typeof key === 'string' ? { model: key } : key) });
async function start(roster: ConfiguredRoster, predecessors: ModelPredecessors = SEED, budget = 100000): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: budget }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, model_predecessors: predecessors }, undefined, { roster });
}
const collaborators = (state: InjectionState) => {
  const block = formatStateBlock(state);
  const at = block.indexOf('## Collaborators');
  if (at < 0) return '';
  const next = block.indexOf('\n## ', at + 5);
  return block.slice(at, next < 0 ? undefined : next);
};
const card = (text: string, label: string) => text.split('\n').find(line => line.startsWith(`- ${label}`)) ?? '';

describe('CP-stm-126 T4: sufficiency fixtures', () => {
  test('burst: 12 rated rows in one director session on one day is 1 occasion, (<8), predecessor shown', async () => {
    for (let i = 0; i < 12; i++) assess('associate', 'dir1', `2026-11-01 0${i % 10}:${String(i).padStart(2, '0')}:00`, SOL);
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(card(text, 'gpt-6.1-sol')).toContain('assessed on 1 occasion here (<8)');
    expect(text).toContain('  - replaced gpt-6-sol (openai), no longer enabled: no attributed record here');
  });
  test('same-day directors: 8 rows from 8 director sessions on one day is 8 occasions, predecessor hidden', async () => {
    for (let i = 1; i <= 8; i++) assess('associate', `dir${i}`, '2026-11-01 10:00:00', SOL);
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(card(text, 'gpt-6.1-sol')).toContain('assessed on 8 occasions here ·');
    expect(text).not.toContain('here (<8)');
    expect(text).not.toContain('replaced gpt-6-sol');
  });
  test('unattributed: 10 mixed or unknown rows are 0 occasions', async () => {
    for (let i = 1; i <= 10; i++) assess('associate', `dir${i}`, '2026-11-01 10:00:00', null, { basis: i % 2 ? 'mixed' : 'unknown' });
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(card(text, 'gpt-6.1-sol')).toBe('- gpt-6.1-sol (openai): not yet assessed here');
  });
  test('stale: 8 occasions, then one row\'s agent_id changed outside the tool, is 7 occasions (<8)', async () => {
    occasions(8, 'associate', SOL);
    const before = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(card(before, 'gpt-6.1-sol')).toContain('assessed on 8 occasions here ·');
    db.exec("UPDATE session_agents SET agent_id = 'associate-gpt' WHERE id = 1");
    const after = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(card(after, 'gpt-6.1-sol')).toContain('assessed on 7 occasions here (<8)');
  });
  test('narrow repeats: 8 occasions of one task type are enough; the card shows the one label', async () => {
    occasions(8, 'associate', SOL, () => 'relevance_grading');
    const text = card(collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] })), 'gpt-6.1-sol');
    expect(text).toContain('assessed on 8 occasions here · last 2026-10-17 · recent high 5 · relevance_grading · named 8');
  });
  test('card fields: (<8) at 7 occasions, none at 8; ratings tallied in scale order; labels cut to 28; basis counted by occasion', async () => {
    occasions(7, 'associate', SOL, i => i === 6 ? 'a-very-long-task-label-that-exceeds-the-limit' : `t${i % 2}`);
    assess('associate', 'dir7', '2026-10-16 11:00:00', SOL, { rating: 'excellent', basis: 'tree' });
    assess('associate', 'dir2', '2026-10-15 09:00:00', SOL, { rating: null });
    const seven = card(collaborators(await start({ status: 'known', agents: [agent('associate', { model: SOL, variant: 'max' })] })), 'gpt-6.1-sol');
    expect(seven).toBe('- gpt-6.1-sol (openai, variant max): assessed on 7 occasions here (<8) · last 2026-10-16 · recent excellent 1, high 4'
      + ' · review, a-very-long-task-label-that…, t1 · named 7');
    assess('associate', 'dir9', '2026-11-02 10:00:00', SOL, { basis: 'config' });
    const eight = card(collaborators(await start({ status: 'known', agents: [agent('associate', { model: SOL, variant: 'max' })] })), 'gpt-6.1-sol');
    expect(eight).toContain('assessed on 8 occasions here · last 2026-11-02');
    expect(eight).toEndWith('named 7, configured 1');
  });
});

describe('CP-stm-126 T5: declared predecessors', () => {
  test('declared, disabled, successor below 8, predecessor with an occasion: its own record nests; at 8 it is gone', async () => {
    assess('associate-gpt', 'dir1', '2026-09-01 10:00:00', SOL0, { task: 'old_review' });
    occasions(3, 'associate', SOL);
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(text).toContain("  - replaced gpt-6-sol (openai), no longer enabled; its own record, not gpt-6.1-sol's: assessed on 1 occasion here"
      + ' · last 2026-09-01 · recent high 1 · old_review · named 1');
    expect(text).not.toMatch(/replaced gpt-6-sol.*\(<8\)/);
    occasions(8, 'associate', SOL);
    expect(collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }))).not.toContain('replaced gpt-6-sol');
  });
  test('predecessor enabled: both are ordinary pairs, nothing nests', async () => {
    assess('associate', 'dir1', '2026-09-01 10:00:00', SOL0);
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL, SOL0)] }));
    expect(text).not.toContain('  - replaced');
    expect(card(text, 'gpt-6-sol')).toContain('assessed on 1 occasion here (<8)');
  });
  test('undeclared: nothing shows; declared without occasions: the no-record line', async () => {
    const undeclared = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }, {}));
    expect(undeclared).not.toContain('  - replaced');
    expect(undeclared).toContain('- not yet assessed here: gpt-6.1-sol (openai)');
    const declared = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }));
    expect(declared).toContain('- gpt-6.1-sol (openai): not yet assessed here\n  - replaced gpt-6-sol (openai), no longer enabled: no attributed record here');
  });
  test('a two-step chain shows only the declared model; a predecessor shared by two successors shows once', async () => {
    const chain = { associate: { [SOL]: SOL0, [SOL0]: 'openai/gpt-5-sol' } };
    const text = collaborators(await start({ status: 'known', agents: [agent('associate', SOL)] }, chain));
    expect(text).toContain('replaced gpt-6-sol');
    expect(text).not.toContain('gpt-5-sol');
    const shared = { associate: { [SOL]: SOL0, 'openai/gpt-6-astra': SOL0 } };
    const twice = collaborators(await start({ status: 'known', agents: [agent('associate', SOL, 'openai/gpt-6-astra')] }, shared));
    expect(twice.match(/replaced gpt-6-sol \(openai\), no longer enabled/g)).toHaveLength(1);
    expect(twice.indexOf('replaced gpt-6-sol')).toBeLessThan(twice.indexOf('gpt-6-astra'));
    // The later successor points back to it (session 4's answer 3), naming the other heading when it is under one.
    expect(twice).toContain('- gpt-6-astra (openai): not yet assessed here\n  - replaced gpt-6-sol (openai): its record is shown above, under gpt-6.1-sol');
    const across = collaborators(await start({ status: 'known', agents: [agent('associate-gpt', SOL), agent('associate-opus', 'openai/gpt-6-astra')] }, shared));
    expect(across).toContain("  - replaced gpt-6-sol (openai): its record is shown above, under associate-gpt's gpt-6.1-sol");
  });
  test('per-role enabled set (F1): a predecessor enabled under another heading of the role is not nested; disabled everywhere it is', async () => {
    const OPUS55 = 'anthropic/opus-5-5', OPUS5 = 'anthropic/opus-5';
    const seed = { associate: { [OPUS55]: OPUS5 } };
    assess('associate-opus', 'dir1', '2026-10-01 10:00:00', OPUS55);
    assess('associate-fable', 'dir2', '2026-10-02 10:00:00', OPUS5);
    const split = collaborators(await start({ status: 'known', agents: [agent('associate-opus', OPUS55), agent('associate-fable', OPUS5)] }, seed));
    expect(split).not.toContain('replaced opus-5 (anthropic)');
    expect(card(split, 'opus-5 (anthropic)')).toContain('assessed on 1 occasion here (<8)');
    const sameHeading = collaborators(await start({ status: 'known', agents: [agent('associate-opus', OPUS55, OPUS5)] }, seed));
    expect(sameHeading).not.toContain('  - replaced');
    const disabled = collaborators(await start({ status: 'known', agents: [agent('associate-opus', OPUS55)] }, seed));
    expect(disabled).toContain("  - replaced opus-5 (anthropic), no longer enabled; its own record, not opus-5-5's: assessed on 1 occasion here");
  });
  test('planner order (F2) uses the rated rows the card counts: a newer unrated row does not make a pair recently assessed', () => {
    assess('associate', 'dir1', '2026-10-01 10:00:00', SOL);
    assess('associate', 'dir2', '2026-11-01 10:00:00', SOL, { rating: null });
    const select = () => selectCollaborators({ db, data: { selectedMs: Date.parse(T) } as SnapshotData, current: [],
      roster: { status: 'known', agents: [agent('associate', SOL)] }, predecessors: {}, displayId: id => id });
    expect(select().lastAssessed.get(`associate:${SOL}`)).toBe(Date.parse('2026-10-01T10:00:00Z'));
    db.exec("UPDATE session_agents SET quality_rating = 'high' WHERE quality_rating IS NULL");
    expect(select().lastAssessed.get(`associate:${SOL}`)).toBe(Date.parse('2026-11-01T10:00:00Z'));
  });
  test('the setting reaches the composer through resolved config: global, custom and project layers merged per pair', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp126-layers-'));
    try {
      const xdg = join(root, 'xdg'), custom = join(root, 'custom'), project = join(root, 'project');
      for (const dir of [join(xdg, 'opencode'), custom, project]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ model_predecessors: { associate: { [SOL]: SOL0, [FLASH]: PRO } } }));
      writeFileSync(join(custom, 'sams.json'), JSON.stringify({ model_predecessors: { associate: { [FLASH]: 'opencode-go/deepseek-v3' } } }));
      writeFileSync(join(project, 'sams.json'), JSON.stringify({ model_predecessors: { associate: { [SOL]: 'openai/gpt-6-astra' } } }));
      const config = resolveConfig(project, { XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: custom }, { persist: false });
      expect(config.model_predecessors).toEqual({ associate: { [SOL]: 'openai/gpt-6-astra', [FLASH]: 'opencode-go/deepseek-v3' } });
      const state = await getContext(db, { session_id: 's', max_tokens: 100000 }, undefined, undefined, undefined, config, undefined,
        { roster: { status: 'known', agents: [agent('associate', SOL, FLASH)] } });
      const text = collaborators(state);
      expect(text).toContain('replaced gpt-6-astra (openai)');
      expect(text).toContain('replaced deepseek-v3 (opencode-go)');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CP-stm-126 T7: session start', () => {
  test('legend defines the occasion; old blended profiles have no line and stay out of the index and recent changes', async () => {
    profile(1, 'associate-gpt', 'Associate-GPT blended', '2026-11-07 00:00:00');
    occasions(2, 'associate', SOL);
    const state = await start({ status: 'known', agents: [agent('associate-gpt', SOL)] });
    const text = collaborators(state);
    expect(text).toContain("An occasion is one director session's rated assessments on one UTC day; (<8) marks fewer than the 8 counted as enough.");
    const block = formatStateBlock(state);
    expect(block).not.toContain('Associate-GPT blended');
    expect(state.metadata.represented_entry_ids).not.toContain('p:1');
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain('p:1');
    expect(state.snapshot!.recent.map(event => event.entry_id)).not.toContain('p:1');
  });
  test('headings under old agent IDs before a switchover and under roles after it carry identical card evidence', async () => {
    occasions(5, 'associate-gpt', SOL); occasions(2, 'associate', SOL);
    const before = collaborators(await start({ status: 'known', agents: [agent('associate-gpt', SOL), agent('associate-glm', 'opencode-go/glm-5.3-flash')] }));
    const after = collaborators(await start({ status: 'known', agents: [agent('associate', SOL, 'opencode-go/glm-5.3-flash')] }));
    expect(before).toContain('**associate-gpt**');
    expect(after).toContain('**associate**');
    expect(card(before, 'gpt-6.1-sol')).toBe(card(after, 'gpt-6.1-sol'));
    expect(card(after, 'gpt-6.1-sol')).toContain('assessed on 5 occasions here (<8)');
  });
  test('a written per-model profile renders with its card as its Agent: line; a predecessor\'s profile only as a summary', async () => {
    profile(2, 'associate:openai/gpt-6.1-sol', 'Associate on Sol');
    profile(3, 'associate-gpt:openai/gpt-6-sol', 'Associate on Sol 6');
    profile(4, 'associate:anthropic/opus-5', 'Associate on Opus 5 (disabled, undeclared)');
    occasions(2, 'associate', SOL);
    const state = await start({ status: 'known', agents: [agent('associate', SOL)] });
    const text = collaborators(state);
    expect(text).toContain('Agent: associate · gpt-6.1-sol (openai) · assessed on 2 occasions here (<8)');
    expect(text).toContain('Associate on Sol body');
    expect(text).toContain('replaced gpt-6-sol (openai), no longer enabled: no attributed record here');
    expect(text).toContain('Associate on Sol 6 summary');
    expect(text).not.toContain('Associate on Sol 6 body');
    expect(formatStateBlock(state)).not.toContain('Associate on Opus 5');
    // 1(c): the predecessor's summary is held (reserved: out of the index) and the shortenable units are pair profiles only.
    expect(state.metadata.represented_entry_ids).toContain('p:3');
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain('p:3');
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain('p:4');
    expect(state.snapshot!.profiles.map(item => item.name)).toEqual(['associate:openai/gpt-6.1-sol']);
  });
  test('1(a)/(b): under a tight allowance only written pair profiles shorten; cards stay; start fit counts pair profiles', async () => {
    profile(2, 'associate:openai/gpt-6.1-sol', 'Associate on Sol');
    profile(3, 'associate:openai/gpt-6-sol', 'Associate on Sol 6'); // a shown predecessor's profile: held as a summary, never counted
    for (let i = 0; i < 40; i++) profile(100 + i, `x-${i}`, `Filler ${i} ${'y'.repeat(400)}`);
    db.exec("UPDATE state_entries SET injection_priority = 'ALWAYS_LOADED', type = 'observation', section = NULL WHERE entry_id LIKE 'p:1__'");
    occasions(2, 'associate', SOL);
    const state = await start({ status: 'known', agents: [agent('associate', SOL), agent('acf-explorer', 'google/gateway-gemini-3.8-flash-high')] }, SEED, 2500);
    const plan = state.snapshot!;
    expect(plan.profiles[0].representation.kind).toBe('summary');
    const text = collaborators(state);
    expect(text).toContain('- not yet assessed here: gateway-gemini-3.8-flash-high (google)');
    expect(text).toContain('Agent: associate · gpt-6.1-sol (openai) · assessed on 2 occasions here (<8)');
    const fit = observeStartFit(state, T, 's', null)!;
    expect(fit.entries.collaborators).toBe(1);
    expect(fit.ids).toContain('p:2');
    expect(fit.ids).not.toContain('p:3');
    expect(text).toContain('Associate on Sol 6 summary');
    expect(formatStateBlock(state)).toContain('least recently assessed first');
  });
  test('1(c): an opening naming a shown predecessor profile says it is a summary line below and does not list it again', async () => {
    profile(3, 'associate:openai/gpt-6-sol', 'Associate on Sol 6');
    occasions(2, 'associate', SOL);
    const state = await getContext(db, { session_id: 's', max_tokens: 100000, user_prompt: 'Please read p:3 before starting.' }, undefined,
      undefined, undefined, { ...CONFIG_DEFAULTS, model_predecessors: SEED }, undefined, { roster: { status: 'known', agents: [agent('associate', SOL)] } });
    const block = formatStateBlock(state);
    const at = block.indexOf("## This project's entries named");
    expect(at).toBeGreaterThan(-1);
    const named = block.slice(at, block.indexOf('\n## ', at + 5));
    expect(named).toMatch(/p:3.*as a summary line below/);
    expect(block.match(/Associate on Sol 6 summary/g)).toHaveLength(1);
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain('p:3');
  });
  test('unknown roster: one compact line per agent, no bodies, no predecessor cards, no disabled generations as cards', async () => {
    profile(2, 'associate:openai/gpt-6.1-sol', 'Associate on Sol');
    profile(1, 'associate-gpt', 'Associate-GPT blended');
    occasions(3, 'associate-gpt', SOL0); occasions(2, 'associate', SOL);
    occasions(2, 'associate-chatgpt', SOL0); // an unmapped historical ID joins no role (F3)
    const state = await start({ status: 'unknown', reason: 'timeout' });
    const text = collaborators(state);
    expect(text).toContain('Configured agent membership is unknown');
    expect(text).toContain("(an occasion is one director session's rated assessments on one UTC day)");
    expect(text).not.toContain('- associate-chatgpt');
    expect(text).toContain('- associate: gpt-6-sol (openai) 3 occasions, gpt-6.1-sol (openai) 2 occasions · per-model profiles p:2 (gpt-6.1-sol)');
    expect(text).not.toContain('  - replaced');
    expect(text).not.toContain('Associate on Sol body');
    expect(formatStateBlock(state)).not.toContain('Associate-GPT blended');
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain('p:2');
  });
  test('the attributed read (F4): before migration 22 nothing is attributed; a broken schema is logged as a fault and reads none', () => {
    occasions(1, 'associate', SOL);
    expect(readAttributedAssessments(db, Date.parse(T))).toHaveLength(1);
    const before22 = createTestDb().db;
    expect(readAttributedAssessments(before22, Date.parse(T))).toEqual([]);
    const broken = createTestDb().db;
    broken.exec('ALTER TABLE session_agents ADD COLUMN model TEXT'); // model without its sibling columns: a fault, not an absence
    expect(() => readAttributedAssessments(broken, Date.parse(T))).not.toThrow();
    expect(readAttributedAssessments(broken, Date.parse(T))).toEqual([]);
    before22.close(); broken.close();
  });
  test('v2 roster membership: a hidden compatibility definition is not a roster agent; a hidden specialist is', async () => {
    const roster = await acquireConfiguredRoster({ agent: { list: async () => ({ data: [
      { id: 'associate', model: { providerID: 'openai', id: 'gpt-6.1-sol' }, modelProfiles: [
        { alias: 'sol', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'max' } },
        { alias: 'flash', model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash' } }] },
      { id: 'associate-gpt', hidden: true, model: { providerID: 'openai', id: 'gpt-6.1-sol' } },
      { id: 'associate-fresh', hidden: true, model: { providerID: 'anthropic', id: 'opus-5-5' } },
      { id: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol' } },
    ] }) } });
    expect(roster).toEqual({ status: 'known', agents: [
      { name: 'associate', models: ['sol: openai/gpt-6.1-sol (variant max)', 'flash: opencode-go/deepseek-v4.1-flash'],
        keys: [{ model: SOL, alias: 'sol', variant: 'max' }, { model: FLASH, alias: 'flash' }] },
      { name: 'associate-fresh', models: ['anthropic/opus-5-5'], keys: [{ model: 'anthropic/opus-5-5' }] },
    ] });
    const text = collaborators(await start(roster));
    expect(text).toContain('**associate**');
    expect(text).toContain('**associate-fresh**');
    expect(text).not.toContain('**associate-gpt**');
    expect(text).toContain('sol = gpt-6.1-sol (openai, variant max)');
  });
  test('Principals and state-manager have no heading, card or profile; a partner on the same model keeps its card', async () => {
    const OPUS55 = 'anthropic/opus-5-5';
    occasions(9, 'principal-opus', OPUS55); occasions(9, 'principal', OPUS55);
    occasions(9, 'state-manager', SOL); occasions(9, 'partner', OPUS55);
    profile(4, 'principal:anthropic/opus-5-5', 'Principal on Opus 5.5');
    profile(5, 'state-manager:openai/gpt-6.1-sol', 'State-manager on Sol');
    profile(6, 'partner:anthropic/opus-5-5', 'Partner on Opus 5.5');
    occasions(9, 'principal-confusable', SOL); // a tasked agent whose ID only starts like a Principal's
    const state = await start({ status: 'known', agents: [agent('principal', OPUS55),
      agent('principal-gemini', 'google/gateway-gemini-3.8-flash-high'), agent('state-manager', SOL, OPUS55),
      agent('partner', OPUS55), agent('principal-confusable', SOL)] }, {});
    const text = collaborators(state);
    expect(text).toContain('**partner**');
    expect(text).toContain('Partner on Opus 5.5 body');
    expect(text).toContain('**principal-confusable**');
    for (const heading of ['**principal**', '**principal-gemini**', '**state-manager**']) expect(text).not.toContain(heading);
    expect(text).toContain('for a Principal, a partner card on the same model, where there is one, is evidence from related work');
    const block = formatStateBlock(state);
    expect(block).not.toContain('Principal on Opus 5.5');
    expect(block).not.toContain('State-manager on Sol');
    const indexed = state.snapshot!.index.map(entry => entry.entry_id);
    expect(indexed).not.toContain('p:4');
    expect(indexed).not.toContain('p:5');
    const unknown = collaborators(await start({ status: 'unknown', reason: 'timeout' }, {}));
    expect(unknown).toContain('- partner: opus-5-5');
    expect(unknown).not.toContain('- principal:');
    expect(unknown).not.toContain('- state-manager:');
  });
});
