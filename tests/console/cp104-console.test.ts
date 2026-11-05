/**
 * CP-stm-104 §3.2 / §3.7 unit tests: the console mode (only the console; ordinary status unchanged), Q-empty forms on
 * v2 observations, F-stale delivery, the SAMS check funnel (written, quoted, forwarded, lost), the output budget, the
 * ordinary start_fit view without the new sample fields, and repair verification (delivered, pending, unverified).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeEntry, supersedeEntry, updateEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { meta } from '../fixtures/cp084.js';
import { getConsole, getStatus } from '../../src/read/status.js';
import { projectConsole, fitBody } from '../../src/console/console.js';
import { writtenLines, forwardedLines, readFunnel } from '../../src/console/funnel.js';
import { verifyRepair } from '../../src/console/verify.js';
import { executeFinding, parseNotes, readFinding } from '../../src/repair/findings.js';
import { staleKey, unitRecordId } from '../../src/repair/keys.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { START_FIT_KEY, startFitStatus } from '../../src/injection/start-fit.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';

const UUID = '10410400-0000-4000-8000-000000000106';
const NAME = 'cp104c';
const ctxFor = (session_id: string, agent_name: string): SessionContext => ({
  session_id, project_path: 'cp104', session_index: 3, session_injected: true, agent_name, entries_created: 0,
  entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-24T12:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});
const AUTHOR = ctxFor('ses_author', 'principal-opus');
const SM = ctxFor('ses_sm', 'state-manager');

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });
function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, NAME);
  meta(db, 'project_uuid', UUID); meta(db, 'project_name', NAME);
  applySearchObservationSchema(db);
  return db;
}
async function create(db: Database, content: string, type = 'project_state'): Promise<string> {
  return (await writeEntry(db, { type, skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: `Entry ${content.slice(0, 16)}`,
    content, compact_summary: 'A faithful agent summary of this entry for the tests.' } as WriteInput, null, AUTHOR)).entry_id;
}
const num = (id: string) => id.slice(id.lastIndexOf(':') + 1);
const version = (db: Database, id: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(id)!.version;
let seq = 0;
function observe(db: Database, kind: 'search' | 'fetch', payload: unknown, opts: { at?: number; agent?: string; root?: string; version?: number } = {}) {
  const json = JSON.stringify(payload);
  db.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid, executor_session_id, observed_agent_id, root_session_id,
      root_evidence_json, started_at_ms, payload_version, payload_json, stored_payload_bytes) VALUES (?, ?, ?, 'ses_w', ?, ?, '{}', ?, ?, ?, ?)`)
    .run(`obs-${++seq}`, kind, UUID, opts.agent ?? 'partner-opus', opts.root ?? 'ses_root', opts.at ?? Date.now(), opts.version ?? 2, json, json.length);
}
const limits = { bytes: 51200, lines: 2000 };

describe('CP-stm-104 console mode', () => {
  test('console_days returns only the console; ordinary status carries no console', async () => {
    const db = project();
    const deps = { readDb: db, federationDb: null, projectPath: 'cp104', embeddingProvider: null };
    const report = await getConsole(deps, { console_days: 7 });
    expect(Object.keys(report)).toEqual(['console']);
    expect(report.console.projects[0]).toMatchObject({ project: NAME, window_days: 7 });
    const ordinary = await getStatus(deps, {});
    expect(JSON.stringify(ordinary)).not.toContain('"console"');
    await expect(getConsole(deps, { console_days: 43 })).rejects.toThrow(/1 to 42/);
  });

  test('Q-empty counts owed pages that showed nothing; zero-match, intentional empty pages and errors stay apart', () => {
    const db = project();
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ canonical_id: `${UUID}:${i + 1}`, rank: i + 1 }));
    observe(db, 'search', { surface: 'native', effective: { offset: 0 }, total_matches: 90, page: [], produced: { utf8_bytes: 100, lines: 3, native_truncation: limits } });
    observe(db, 'search', { surface: 'native', effective: { offset: 0 }, total_matches: 0, page: [], produced: { utf8_bytes: 10, lines: 2, native_truncation: limits } });
    observe(db, 'search', { surface: 'native', effective: { offset: 20 }, total_matches: 5, page: [], produced: { utf8_bytes: 10, lines: 2, native_truncation: limits } });
    observe(db, 'search', { surface: 'native', effective: { offset: 0 }, total_matches: 5, page: page(5), error_code: 'x', produced: {} });
    observe(db, 'search', { surface: 'native', effective: { offset: 0 }, total_matches: 9, page: page(4), produced: { utf8_bytes: 900, lines: 7, native_truncation: limits },
      presentation: { deferred_to_next_page: 5 }, next_offset: 4 }, { root: 'ses_r2' });
    observe(db, 'search', { surface: 'native', effective: { offset: 4 }, total_matches: 9, page: page(5), produced: { utf8_bytes: 900, lines: 7, native_truncation: limits } }, { root: 'ses_r2' });
    observe(db, 'search', { surface: 'native', effective: { offset: 0 }, total_matches: 3, page: [] }, { version: 1 });
    const body = projectConsole(db, {}, 7);
    expect(body.search.q_empty).toMatchObject({ count: 1, zero_match: 1, intentional_empty_pages: 1, errors_excluded: 1 });
    expect(body.search).toMatchObject({ v1_searches: 1, v2_searches: 6 });
    expect(body.search.q_hidden).toMatchObject({ deferred_rows: 5, deferred_pages: 1, deferred_pages_followed: 1 });
  });

  test('F-stale counts own IDs not current at fetch time, with v2 whole visible delivery', async () => {
    const db = project();
    const old = await create(db, 'An owner entry.', 'decision');
    await supersedeEntry(db, { entry_id: old, version: version(db, old), new_content: 'An owner entry, revised.', reason: 'r' } as any, null, AUTHOR);
    observe(db, 'fetch', { requested: [{ canonical_id: old, returned_visible: true, in_part: 'whole' }, { canonical_id: 'other-uuid:5' }] }, { at: Date.now() + 1000 });
    const body = projectConsole(db, {}, 7, Date.now() + 2000);
    expect(body.fetch.f_stale).toMatchObject({ requested_ids: 1, delivered_whole: 1, foreign_ids: 1 });
  });

  test('the body fits a small budget by trimming examples, then falls back to the headline', () => {
    const body = { project: 'p', headline: ['a'], window_days: 7, metric: { examples: Array.from({ length: 50 }, (_, i) => `example ${i} `.repeat(4)) } };
    const fitted = fitBody(body, 800);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(800);
    expect(fitted.examples_trimmed).toBeGreaterThan(0);
    expect(fitBody(body, 60)).toMatchObject({ detail: 'omitted: over the output budget' });
  });

  test('the ordinary start_fit view leaves the console\'s sample fields out', () => {
    const db = project();
    const day = { day: '2026-10-24', at: '2026-10-24T12:00:00.000Z', session: 's', notice_key: null, allowance: 25000,
      shortened: { backbone: 0, collaborators: 0, pins: 0 }, entries: { backbone: 0, collaborators: 0, pins: 0 }, held_tokens: 1, full_fit_tokens: 1,
      over_share: 0, ids: [], ids_total: 0, held_cited_not_current: { citations: 2, entries: 1, by_state: { superseded: 2 }, checked: true },
      stale_pointers: { total: 0, pairs: [] } };
    db.query("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(START_FIT_KEY, JSON.stringify({ version: 1, days: [day] }));
    const raw = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(START_FIT_KEY)!.value;
    const view = JSON.stringify(startFitStatus(db, raw, NAME));
    expect(view).not.toContain('stale_pointers');
    expect(view).not.toContain('held_cited_not_current');
  });
});

describe('CP-stm-104 SAMS check funnel', () => {
  test('lines after the last heading count; quoted and fenced blocks do not', () => {
    const text = 'Report.\n> SAMS check:\n> - stale: x:1 — quoted\n```\nSAMS check:\n- stale: x:2 — fenced\n```\nSAMS check:\n- stale: x:3 — says a; now b, per c (from ses_1 / partner-gpt)\n- misled: x:4 via search — I acted on y; wrong because z\n';
    const found = writtenLines(text);
    expect(found.lines.map(l => [l.kind, l.entry])).toEqual([['stale', 'x:3'], ['misled', 'x:4']]);
    expect(found.lines[0].line).toBe('stale: x:3 — says a; now b, per c');
    expect(writtenLines('Done.\nSAMS check: sent to state-manager').sent).toBe(true);
    expect(forwardedLines('Please record.\n\nSAMS check reports:\n- stale: x:3 — says a; now b, per c (from ses_1 / partner-gpt)\n\nThanks')).toEqual(['stale: x:3 — says a; now b, per c']);
  });

  test('written, forwarded and lost lines over a host store', () => {
    const db = project();
    const host = new Database(':memory:');
    open.push(host);
    host.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
    const now = Date.now();
    const add = (session: string, parent: string | null, agent: string, role: 'user' | 'assistant', text: string, t: number) => {
      db.query("INSERT OR IGNORE INTO sessions (id, started_at, primary_agent) VALUES (?, datetime('now'), ?)").run(session, agent);
      host.query('INSERT OR IGNORE INTO session (id, parent_id) VALUES (?, ?)').run(session, parent);
      host.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(`m-${session}-${t}`, session, t, JSON.stringify({ role }));
      host.query('INSERT INTO part VALUES (?, ?, ?, ?)').run(`p-${session}-${t}`, `m-${session}-${t}`, session, JSON.stringify({ type: 'text', text }));
    };
    add('ses_sub1', 'ses_dir', 'partner-gpt', 'assistant', `Done.\nSAMS check:\n- stale: ${NAME}:3 — says a; now b, per c\n`, now - 5000);
    add('ses_sub2', 'ses_dir', 'associate-opus', 'assistant', `Done.\nSAMS check:\n- unfindable: ${NAME}:9 — searched "q"; reached it via a file\n`, now - 4000);
    add('ses_smx', 'ses_dir', 'state-manager', 'user', `Request.\n\nSAMS check reports:\n- stale: ${NAME}:3 — says a; now b, per c (from ses_sub1 / partner-gpt)\n`, now - 1000);
    const forms = ownProjectForms(db);
    const funnel = readFunnel({ db, hostDb: host, sinceMs: now - 86400000, ownEntry: ref => ref.startsWith(`${forms.name}:`) });
    expect(funnel).toMatchObject({ state: 'complete', written: 2, forwarded: 1, forwarded_share_within_7_days: 0.5 });
    expect(funnel.examples.not_forwarded).toEqual([`unfindable: ${NAME}:9 — searched "q"; reached it via a file`]);
  });
});

describe('CP-stm-120 M4 forwarding count', () => {
  const LINE_3 = `stale: ${NAME}:3 — says a; now b, per c`;
  test('report lines under any SAMS check heading count; mentions, markers, fences and quotes do not', () => {
    // positive: the heading directors actually write, with the forwarded line's from-tag
    expect(forwardedLines(`Request.\n\nSAMS check (forwarded verbatim from my subagent):\n- ${LINE_3} (from ses_sub1 / associate-gpt)\n\n1. Update it.`)).toEqual([LINE_3]);
    expect(forwardedLines(`**SAMS check reports:**\n- ${LINE_3}\n`)).toEqual([LINE_3]);
    expect(forwardedLines(`SAMS check:\n\n- ${LINE_3}\n- unfindable: ${NAME}:9 — searched "q"; reached it via a file\n`)).toHaveLength(2);
    expect(forwardedLines(`SAMS check from session 2:\n- ${LINE_3}\n\nSAMS check from session 5:\n- stale: ${NAME}:4 — says d; now e, per f\n`)).toHaveLength(2);
    // confusable negatives: same lines, no heading that introduces them
    expect(forwardedLines(`Please treat the SAMS check lines below as advisory.\n- ${LINE_3}\n`)).toEqual([]);
    expect(forwardedLines(`Done.\nSAMS check: sent to state-manager\n- ${LINE_3}\n`)).toEqual([]);
    expect(forwardedLines(`SAMS check reports:\nNone this time; the entries read were current.\n- ${LINE_3}\n`)).toEqual([]);
    expect(forwardedLines(`Format:\n\`\`\`\nSAMS check:\n- ${LINE_3}\n\`\`\`\n`)).toEqual([]);
    expect(forwardedLines(`> SAMS check:\n> - ${LINE_3}\n`)).toEqual([]);
    // Audit r1 F1: a tilde fence, and a three-backtick example nested in a four-backtick fence, are examples too.
    expect(forwardedLines(`Format:\n~~~md\nSAMS check:\n- ${LINE_3}\n~~~\n`)).toEqual([]);
    expect(forwardedLines(`Format:\n\`\`\`\`md\n\`\`\`\nSAMS check:\n- ${LINE_3}\n\`\`\`\n\`\`\`\`\n`)).toEqual([]);
    // The confusable twin: once a fence closes, an actual block after it still counts.
    expect(forwardedLines(`Format:\n~~~\nexample\n~~~\nSAMS check:\n- ${LINE_3}\n`)).toEqual([LINE_3]);
  });

  test('the request is the first user message with non-synthetic text; a missing request is partial, never a complete zero', () => {
    const db = project();
    const host = new Database(':memory:');
    open.push(host);
    host.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
    const now = Date.now();
    const add = (session: string, parent: string | null, agent: string, role: 'user' | 'assistant', text: string, t: number, synthetic = false) => {
      db.query("INSERT OR IGNORE INTO sessions (id, started_at, primary_agent) VALUES (?, datetime('now'), ?)").run(session, agent);
      host.query('INSERT OR IGNORE INTO session (id, parent_id) VALUES (?, ?)').run(session, parent);
      host.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(`m-${session}-${t}`, session, t, JSON.stringify({ role }));
      host.query('INSERT INTO part VALUES (?, ?, ?, ?)').run(`p-${session}-${t}`, `m-${session}-${t}`, session,
        JSON.stringify({ type: 'text', text, ...(synthetic ? { synthetic: true } : {}) }));
    };
    const forms = ownProjectForms(db);
    const read = () => readFunnel({ db, hostDb: host, sinceMs: now - 86400000, ownEntry: ref => ref.startsWith(`${forms.name}:`) });
    // the subagent's return block, then a state-manager session opened by a synthetic start notice 1 ms before the request
    add('ses_sub1', 'ses_dir', 'associate-gpt', 'assistant', `Done.\nSAMS check:\n- ${LINE_3}\n`, now - 5000);
    add('ses_sm1', 'ses_dir', 'state-manager', 'user', `<sams:state project="x">\nSAMS check reports:\n- stale: ${NAME}:77 — notice text, not a request\n</sams:state>`, now - 1001, true);
    add('ses_sm1', 'ses_dir', 'state-manager', 'user', `Request.\n\nSAMS check (forwarded verbatim from my subagent):\n- ${LINE_3} (from ses_sub1 / associate-gpt)\n`, now - 1000);
    // the state-manager's own final message carries a SAMS check block too: never a forwarded line
    add('ses_sm1', 'ses_dir', 'state-manager', 'assistant', `Recorded.\nSAMS check:\n- stale: ${NAME}:5 — says g; now h, per i\n`, now - 900);
    expect(read()).toMatchObject({ state: 'complete', written: 1, forwarded: 1, forwarded_share_within_7_days: 1 });
    // a subagent block never forwarded, and a request that only mentions SAMS check: written grows, forwarded does not
    add('ses_sub2', 'ses_dir', 'partner-gpt', 'assistant', `Done.\nSAMS check:\n- unfindable: ${NAME}:9 — searched "q"; reached it via a file\n`, now - 800);
    add('ses_sm2', 'ses_dir', 'state-manager', 'user', 'Request. No SAMS check lines this time.', now - 700);
    expect(read()).toMatchObject({ state: 'complete', written: 2, forwarded: 1, forwarded_share_within_7_days: 0.5 });
    // a state-manager session whose only user message is synthetic: its request cannot be found, so the count is partial
    add('ses_sm3', 'ses_dir', 'state-manager', 'user', '<sams:state project="x">start</sams:state>', now - 600, true);
    const partial = read();
    expect(partial).toMatchObject({ state: 'partial', forwarded: 1 });
    expect(partial.reason).toContain('1 state-manager session without a findable request');
  });
});

describe('CP-stm-104 verification', () => {
  test('an offer repair is delivered by a confirmed start of its corrected revision; pending before; unverified after 14 days', async () => {
    const db = project();
    const owner = await create(db, 'The owner, first version.', 'decision');
    const sentence = `The front belongs to ${NAME}:${num(owner)}.`;
    const unit = await create(db, `${sentence} The rest stays.`);
    const next = (await supersedeEntry(db, { entry_id: owner, version: version(db, owner), new_content: 'The owner, second version.', reason: 'r' } as any, null, AUTHOR)).new_entry_id as string;
    await updateEntry(db, { entry_id: unit, version: version(db, unit),
      content_edits: [{ op: 'replace', old_text: `${NAME}:${num(owner)}`, new_text: `${NAME}:${num(next)}` }], reason: 'repoint' } as any, null, SM);
    const item = unitRecordId(staleKey(num(owner), 'superseded', sentence), num(unit));
    executeFinding(db, { action: 'resolve', item, outcome: 'repaired', diagnosis: 'stale_pointer', reason: 'repointed', trigger: 'notice' }, { session_id: 'ses_sm', agent: 'state-manager' });
    const notes = parseNotes(readFinding(db, item)!.notes)!;
    const outcome = notes.outcomes[0];
    const ctx = { db, forms: ownProjectForms(db), nowMs: Date.now() };
    expect(verifyRepair(ctx, item, notes, outcome)).toBe('pending');
    expect(verifyRepair({ ...ctx, nowMs: Date.now() + 15 * 86400000 }, item, notes, outcome)).toBe('unverified');
    const pk = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(unit)!.id;
    db.query(`INSERT INTO injection_log (session_id, state_entry_id, content_hash, injected_at, injection_type, observed_revision, carrier_saved)
      VALUES ('ses_later', ?, 'h', datetime('now', '+1 minute'), 'initial', ?, 1)`).run(pk, outcome.repair!.observed_revision);
    expect(verifyRepair(ctx, item, notes, outcome)).toBe('delivered');
  });
});
