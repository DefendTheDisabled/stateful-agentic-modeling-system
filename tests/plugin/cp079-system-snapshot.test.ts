/** CP-stm-079 T-B2/B3/B5: text snapshots never become lifecycle authority. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { CONFIG_DEFAULTS, type SamsConfig } from '../../src/plugin/config.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { readMigrationStatus, readMigrationStatusResult } from '../../src/plugin/lifecycle-authority.js';
import { handleSystemTransform, resolveSystemInstructions, type SAMSPluginState } from '../../src/plugin/index.js';
import { SessionManager } from '../../src/plugin/session.js';
import { clearAllSamsRuntimeReadiness, isSamsRuntimeReady } from '../../src/plugin/runtime-readiness.js';
import { getSessionParentStatus } from '../../src/session/session-access.js';
import { getState } from '../../src/read/tools.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { createOpenCodeTestDb } from '../session/session-test-helpers.js';

let db: Database;
let oc: Database;
let facade: Database;
let statusFailure = false;
let backlogFailure = false;
let backlogReads = 0;
let parentFailure = false;
beforeEach(() => {
  ({ db } = createTestDb()); seedProjectMeta(db, 'cp079-project');
  oc = createOpenCodeTestDb();
  oc.query('INSERT INTO project (id, worktree) VALUES (?, ?)').run('cp079', '/cp079/project');
  statusFailure = false; backlogFailure = false; backlogReads = 0; parentFailure = false;
  // Only the named read fails. Identity/session lookups cannot accidentally stand in
  // for the migration-status failure requested by T-B5.
  facade = new Proxy(db, { get(target, key) {
    if (key === 'query') return (sql: string) => {
      if (sql.includes("WHERE key = 'migration_status'") && statusFailure) throw new Error('status read only');
      if (sql.includes("json_extract(metadata, '$.compact_summary_source')")) {
        backlogReads++;
        if (backlogFailure) throw new Error('backlog read only');
      }
      return target.query(sql);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  clearAllSamsRuntimeReadiness();
});
afterEach(() => { clearAllSamsRuntimeReadiness(); cleanupDb(db); oc.close(); });

const config = (over: Partial<SamsConfig> = {}): SamsConfig => ({ ...CONFIG_DEFAULTS, state_update_agents: ['primary'], ...over });
const handler = (over: Partial<SamsConfig> = {}) => new SystemInstructionHandler(facade, config(over));
const snapshots = (h: SystemInstructionHandler) => Reflect.get(h, 'sessionSnapshots') as Map<string, { agentName: string; text: string }>;
function status(value: string | null): void {
  if (value === null) db.query("DELETE FROM project_meta WHERE key = 'migration_status'").run();
  else db.query("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', ?)").run(value);
}
function pending(id = 'cp079-project:1'): void {
  db.query(`INSERT INTO state_entries (entry_id, type, title, content, actor_type, estimated_tokens, compact_summary, metadata)
    VALUES (?, 'working_model', 'Pending title', 'Source', 'agent', 9000, 'Extractive placeholder summary', '{"compact_summary_source":"extractive"}')`).run(id);
}
function summarized(id = 'cp079-project:1'): void {
  db.query(`UPDATE state_entries SET compact_summary = 'Agent summary', metadata = '{"compact_summary_source":"agent_generated"}' WHERE entry_id = ?`).run(id);
}
function session(id: string, parent: string | null, agent: string | null): void {
  oc.query('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, 1, 1)').run(id, 'cp079', parent, id);
  if (agent !== null) userAgent(id, agent);
}
function userAgent(id: string, agent: string): void {
  oc.query('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, 2, 2, ?)').run(`msg_${id}_${agent}`, id, JSON.stringify({ role: 'user', agent }));
}
function state(h: SystemInstructionHandler, manager = new SessionManager()): SAMSPluginState {
  const sessionFacade = new Proxy(oc, { get(target, key) {
    if (key === 'query') return (sql: string) => {
      if (parentFailure && sql === 'SELECT parent_id FROM session WHERE id = ?') throw new Error('parent read only');
      return target.query(sql);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { db, sessionDb: sessionFacade, sessionManager: manager, systemInstructionHandler: h,
    resolvedConfig: config(), projectPath: '/cp079/project' } as unknown as SAMSPluginState;
}

describe('CP-stm-079 T-B5 — captured bytes, live lifecycle sample', () => {
  test('T-B5: withdrawal and a failed status read leave bytes stable; a new session gets the live text', () => {
    const h = handler();
    const first = h.getInstructions('real-primary', false, 'one');
    expect(first).toContain('# SAMS State-Update Layer');
    status('opted_out');
    expect(h.getInstructions('real-primary', false, 'one')).toBe(first);
    expect(h.getMigrationStatus()).toBe('opted_out');
    expect(h.getInstructions('real-primary', false, 'new')).toContain('This project is opted out');
    statusFailure = true;
    expect(h.getInstructions('real-primary', false, 'one')).toBe(first);
    expect(h.getMigrationStatus()).toBeNull();
    statusFailure = false;
    expect(h.getInstructions('real-primary', false, 'one')).toBe(first);
    expect(h.getMigrationStatus()).toBe('opted_out');
  });
  test('first failed read is not captured; successful absence IS known and can be captured', () => {
    const h = handler(); statusFailure = true;
    const failed = h.getInstructions('real-primary', false, 'one');
    expect(failed).toContain('SAMS Lifecycle Setup / Onboarding');
    expect(snapshots(h).size).toBe(0);
    expect(readMigrationStatusResult(facade)).toEqual({ ok: false });
    expect(readMigrationStatus(facade)).toBeNull();
    statusFailure = false;
    const known = h.getInstructions('real-primary', false, 'one');
    expect(known).toContain('# SAMS State-Update Layer'); expect(known).not.toBe(failed);
    expect(snapshots(h).size).toBe(1);
    status(null);
    expect(readMigrationStatusResult(facade)).toEqual({ ok: true, value: null });
    const absent = h.getInstructions('real-primary', false, 'absent');
    status('adopted');
    expect(h.getInstructions('real-primary', false, 'absent')).toBe(absent);
  });
  test('T-B5-ready: withdrawal or only the status read failing cannot republish adopted readiness', () => {
    session('ready', null, 'real-primary');
    const h = handler(); const s = state(h);
    const first = { system: [] as string[] };
    expect(handleSystemTransform(s, { sessionID: 'ready' }, first)).toBe(true);
    expect(isSamsRuntimeReady('/cp079/project')).toBe(true);
    clearAllSamsRuntimeReadiness(); status('opted_out');
    const withdrawn = { system: [] as string[] };
    handleSystemTransform(s, { sessionID: 'ready' }, withdrawn);
    expect(withdrawn.system).toEqual(first.system);
    expect(isSamsRuntimeReady('/cp079/project')).toBe(false);
    status('adopted'); statusFailure = true; clearAllSamsRuntimeReadiness();
    const failed = { system: [] as string[] };
    handleSystemTransform(s, { sessionID: 'ready' }, failed);
    expect(failed.system).toEqual(first.system);
    expect(h.getMigrationStatus()).toBeNull();
    expect(isSamsRuntimeReady('/cp079/project')).toBe(false);
  });
  test('T-B5-ready negative: an onboarding snapshot with a NOW-adopted live sample publishes readiness', () => {
    session('onboarding', null, 'real-primary'); status('not_started');
    const h = handler(); const s = state(h);
    const first = { system: [] as string[] };
    handleSystemTransform(s, { sessionID: 'onboarding' }, first);
    expect(isSamsRuntimeReady('/cp079/project')).toBe(false);
    status('adopted'); clearAllSamsRuntimeReadiness();
    const next = { system: [] as string[] };
    handleSystemTransform(s, { sessionID: 'onboarding' }, next);
    expect(next.system).toEqual(first.system);
    expect(h.getMigrationStatus()).toBe('adopted');
    expect(isSamsRuntimeReady('/cp079/project')).toBe(true);
  });
  test('T-B5c: unknown role is not captured; known role later captures, even with a confusable name', () => {
    const h = handler();
    const unknown = h.getInstructions('principal-confusable', undefined, 'role');
    expect(unknown).toContain('# SAMS State-Update Layer'); expect(snapshots(h).size).toBe(0);
    const known = h.getInstructions('principal-confusable', true, 'role');
    expect(known).not.toContain('# SAMS State-Update Layer'); expect(known).not.toBe(unknown);
    status('opted_out');
    expect(h.getInstructions('principal-confusable', true, 'role')).toBe(known);
  });
  test('T-B5c: placeholders and fail-closed unidentified subagents create no snapshot', () => {
    session('root-placeholder', null, null); session('child-placeholder', 'parent', null);
    const h = handler(); const manager = new SessionManager(); const s = state(h, manager);
    expect(resolveSystemInstructions(s, 'root-placeholder')).not.toBeNull();
    expect(snapshots(h).size).toBe(0);
    manager.addToSessionTree('parent', 'child-placeholder', 'unknown', 'unknown');
    expect(resolveSystemInstructions(s, 'child-placeholder')).toBeNull();
    expect(snapshots(h).size).toBe(0);
    userAgent('root-placeholder', 'real-primary');
    expect(resolveSystemInstructions(s, 'root-placeholder')).toContain('# SAMS State-Update Layer');
    expect(snapshots(h).get('root-placeholder')?.agentName).toBe('real-primary');
  });
  test('T-B5d: sessions are separate; switch and switch-back each rebuild; excluded null is never captured', () => {
    const h = handler(); const first = h.getInstructions('real-primary', false, 'one');
    status('opted_out');
    const second = h.getInstructions('real-primary', false, 'two');
    expect(second).not.toBe(first);
    expect(h.getInstructions('real-primary', false, 'one')).toBe(first);
    expect(h.getInstructions('partner-gpt', false, 'one')).toContain('This project is opted out');
    status('in_progress');
    const back = h.getInstructions('real-primary', false, 'one');
    expect(back).not.toBe(first); expect(back).toContain('in_progress');
    expect(h.getInstructions('associate-fresh', true, 'excluded')).toBeNull();
    expect(snapshots(h).has('excluded')).toBe(false);
  });
  test('no session ID is per call; a new handler is a declared restart boundary', () => {
    const h = handler();
    const first = h.getInstructions('real-primary', false, 'one');
    const noId = h.getInstructions('real-primary', false);
    status('opted_out');
    expect(h.getInstructions('real-primary', false)).not.toBe(noId);
    expect(h.getInstructions('real-primary', false, 'one')).toBe(first);
    expect(handler().getInstructions('real-primary', false, 'one')).not.toBe(first);
  });
  test('T-B5 bound: exactly 512 sessions, oldest-first, hits do not refresh age', () => {
    status('not_started'); const h = handler();
    const first = h.getInstructions('real-primary', false, 'oldest');
    const next = h.getInstructions('real-primary', false, 'next');
    for (let i = 0; i < 510; i++) h.getInstructions('real-primary', false, `s${i}`);
    expect(snapshots(h).size).toBe(512);
    expect(h.getInstructions('real-primary', false, 'oldest')).toBe(first);
    status('opted_out'); h.getInstructions('real-primary', false, 'newest');
    expect(snapshots(h).size).toBe(512); expect(snapshots(h).has('oldest')).toBe(false);
    expect(h.getInstructions('real-primary', false, 'next')).toBe(next);
    expect(h.getInstructions('real-primary', false, 'oldest')).not.toBe(first);
  });
});

describe('CP-stm-079 T-B2 — pending summaries are part of the snapshot', () => {
  // Independent literal: the production text must match the Principal's B2 ruling,
  // not an exported constant that a regression could change along with the test.
  const pendingInstruction = "At the start of this session, the following entries needed concise summaries. Read each via `sams_get_state`; skip any that has been invalidated or superseded, or whose `metadata.compact_summary_source` is no longer `extractive` (another session has already summarized it). Otherwise write its summary as your Summaries instructions describe, and set it with `sams_update`'s `compact_summary` parameter.";
  test('table remains byte-identical after summary write; new session and no-ID builds see current rows', () => {
    pending(); const h = handler();
    const first = h.getInstructions('state-manager', true, 'sm1');
    expect(first).toContain(pendingInstruction);
    expect(first).toContain('cp079-project:1'); expect(backlogReads).toBe(1);
    summarized();
    expect(h.getInstructions('state-manager', true, 'sm1')).toBe(first); expect(backlogReads).toBe(1);
    expect(h.getInstructions('state-manager', true, 'sm2')).not.toContain('Pending compact_summary Generation');
    pending('cp079-project:2');
    const noId = h.getInstructions('state-manager', true);
    expect(noId).toContain('cp079-project:2');
    summarized('cp079-project:2');
    expect(h.getInstructions('state-manager', true)).not.toBe(noId);
  });
  test('T-B2 populated extractive summaries stay actionable; get-state exposes the parsed source', () => {
    pending();
    // The same read function used by sams_get_state, followed by the tool's JSON
    // serialization: metadata must reach the agent as a field, not raw JSON text.
    const result = JSON.parse(JSON.stringify(getState(db, { entry_ids: ['cp079-project:1'] })));
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0];
    expect(entry.compact_summary).toBe('Extractive placeholder summary');
    expect(typeof entry.metadata).toBe('object');
    expect(entry.metadata.compact_summary_source).toBe('extractive');
    expect(entry.invalid_at).toBeNull();

    const text = handler().getInstructions('state-manager', true, 'populated') ?? '';
    const acceptsActionableRow = (candidate: string): boolean =>
      candidate.includes(pendingInstruction) && candidate.includes('| cp079-project:1 | 9000 | Pending title |');
    expect(acceptsActionableRow(text)).toBe(true);

    // Confusable negative: SAME populated row/table/session, only the old skip
    // sentence restored. Presence-based skipping would abandon this pending row.
    const oldInstruction = 'At the start of this session, the following entries needed concise summaries. Read each via `sams_get_state`; skip any that already has a `compact_summary` or is no longer current. Otherwise generate a summary capturing the key point, and write via `sams_update` with the `compact_summary` parameter.';
    const oldText = text.replace(pendingInstruction, oldInstruction);
    expect(oldText).not.toBe(text);
    expect(oldText).toContain('## Pending compact_summary Generation');
    expect(oldText).toContain('| cp079-project:1 | 9000 | Pending title |');
    expect(oldText).toContain("If you don't complete all entries, the remaining will be presented to the next state-manager session.");
    expect(acceptsActionableRow(oldText)).toBe(false);
  });
  test('query failure and no rows capture absence; non-state-manager never queries the table', () => {
    pending(); const h = handler(); backlogFailure = true;
    const failed = h.getInstructions('state-manager', true, 'failed');
    expect(failed).not.toContain('Pending compact_summary Generation'); expect(backlogReads).toBe(1);
    backlogFailure = false;
    expect(h.getInstructions('state-manager', true, 'failed')).toBe(failed); expect(backlogReads).toBe(1);
    expect(h.getInstructions('state-manager', true, 'new')).toContain('cp079-project:1');
    summarized();
    const empty = h.getInstructions('state-manager', true, 'empty');
    pending('cp079-project:2');
    expect(h.getInstructions('state-manager', true, 'empty')).toBe(empty);
    const count = backlogReads;
    expect(h.getInstructions('real-primary', false, 'primary')).not.toContain('Pending compact_summary Generation');
    expect(backlogReads).toBe(count);
  });
  test('an archived entry awaiting a summary is not listed; the same entry searchable is (release design, porter ISC 18533)', () => {
    pending('cp079-project:1'); pending('cp079-project:2');
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE entry_id = ?").run('cp079-project:2');
    const archived = handler().getInstructions('state-manager', true, 'archived') ?? '';
    expect(archived).toContain('| cp079-project:1 | 9000 | Pending title |');
    expect(archived).not.toContain('cp079-project:2');
    // Confusable control: the same row at SEARCH_AVAILABLE is listed, so only the priority decides.
    db.query("UPDATE state_entries SET injection_priority = 'SEARCH_AVAILABLE' WHERE entry_id = ?").run('cp079-project:2');
    expect(handler().getInstructions('state-manager', true, 'searchable')).toContain('| cp079-project:2 | 9000 | Pending title |');
    // Only archived rows pending: no table at all.
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE'").run();
    expect(handler().getInstructions('state-manager', true, 'none')).not.toContain('Pending compact_summary Generation');
  });
  test('T-B5b: a pre-adoption snapshot keeps no table after adoption; next session gets it', () => {
    pending(); status('not_started'); const h = handler();
    const first = h.getInstructions('state-manager', true, 'pre');
    expect(first).not.toContain('Pending compact_summary Generation'); expect(backlogReads).toBe(0);
    status('adopted');
    expect(h.getInstructions('state-manager', true, 'pre')).toBe(first); expect(backlogReads).toBe(0);
    expect(h.getMigrationStatus()).toBe('adopted');
    expect(h.getInstructions('state-manager', true, 'new')).toContain('cp079-project:1'); expect(backlogReads).toBe(1);
  });
});

describe('CP-stm-079 T-B3 — authoritative cold parent, unknown is never root', () => {
  test('cold OpenCode child with NO SAMS row equals a warm tree node, despite a principal-like name', () => {
    session('child', 'parent', 'principal-confusable');
    expect(getSessionParentStatus(oc, 'child')).toBe('child');
    expect(db.query('SELECT id FROM sessions WHERE id = ?').get('child')).toBeNull();
    const cold = resolveSystemInstructions(state(handler()), 'child');
    const warmManager = new SessionManager();
    warmManager.addToSessionTree('parent', 'child', 'principal-confusable', 'test');
    const warm = resolveSystemInstructions(state(handler(), warmManager), 'child');
    expect(cold).toBe(warm); expect(cold).not.toContain('# SAMS State-Update Layer');
  });
  test('persisted OpenCode root is primary even when its name does not say principal', () => {
    session('root', null, 'ordinary-agent');
    expect(getSessionParentStatus(oc, 'root')).toBe('root');
    expect(resolveSystemInstructions(state(handler()), 'root')).toContain('# SAMS State-Update Layer');
  });
  test('parent read failure keeps heuristic and does not freeze it; unknown plus a positive mirror stays child', () => {
    session('unknown', 'parent', 'principal-confusable');
    expect(getSessionParentStatus(oc, 'absent')).toBe('unknown');
    expect(getSessionParentStatus(null, 'absent')).toBe('unknown');
    parentFailure = true;
    const h = handler(); const s = state(h);
    const guess = resolveSystemInstructions(s, 'unknown');
    expect(guess).toContain('# SAMS State-Update Layer'); expect(snapshots(h).size).toBe(0);
    parentFailure = false;
    expect(resolveSystemInstructions(s, 'unknown')).not.toContain('# SAMS State-Update Layer'); expect(snapshots(h).size).toBe(1);
    parentFailure = true;
    const mirror = new SessionManager(); mirror.getOrCreateSession(db, 'unknown', '/cp079/project');
    db.query('UPDATE sessions SET parent_session_id = ? WHERE id = ?').run('parent', 'unknown');
    expect(resolveSystemInstructions(state(handler(), mirror), 'unknown')).not.toContain('# SAMS State-Update Layer');
  });
});

test('CP-stm-079 T-B6: rendered base and state-update text no longer address the runtime', () => {
  const text = handler().getInstructions('real-primary', false, 'rendered') ?? '';
  expect(text).toContain('Stateful Agentic'); expect(text).toContain('# SAMS State-Update Layer');
  expect(text).not.toContain('Emit this normal');
  const readded = `${text}\nEmit this normal SAMS layer only when runtime has dynamically verified exact adoption.`;
  expect(readded.includes('Emit this normal')).toBe(true); // calibrated opposite result
});
