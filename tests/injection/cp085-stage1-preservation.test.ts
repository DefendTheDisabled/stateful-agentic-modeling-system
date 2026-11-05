import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { SessionManager } from '../../src/plugin/session.js';
import { MessageHandler } from '../../src/plugin/message.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { runProgrammaticMaintenance, getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { identifyArchivalCandidates } from '../../src/lifecycle/archival.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { detectStimulus, stripSAMSMarkers } from '../../src/activation/stimulus.js';
import { applyGates, scoreActivation } from '../../src/activation/scoring.js';
import { checkActivation } from '../../src/activation/engine.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { attestTestVectors } from '../fixtures/cp106-vectors.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import type { InjectionState } from '../../src/types.js';

const T = '2026-10-14T12:00:00.000Z';
let db: Database;
let vecAvailable: boolean;
let ownedRoots: string[];
beforeEach(() => {
  setSystemTime(new Date(T));
  ({ db, vecAvailable } = createTestDb());
  seedProjectMeta(db);
  db.exec(`INSERT INTO sessions(id,started_at,last_activity_at,session_index)
    VALUES ('current','2026-10-14 11:59:00','2026-10-14 12:00:00',25)`);
  ownedRoots = [];
});
afterEach(() => {
  cleanupDb(db);
  Bun.gc(true);
  for (const root of ownedRoots) rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  setSystemTime();
});

function seed(n: number, priority = 'ALWAYS_LOADED', tokens = 20): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,
    injection_priority,estimated_tokens,compact_summary,metadata,storage_strength,access_count,last_accessed_at,
    created_at,modified_at,triggers)
    VALUES (?,'guide',?,?, 'agent',?,?,?, '{"compact_summary_source":"agent_generated"}',1.49,0,NULL,
      '2026-10-01 00:00:00','2026-10-01 00:00:00','["quasarcue"]')`)
    .run(`test-project:${n}`, `Guide ${n}`, `quasarcue state modelling guide ${n}`, priority, tokens, `Summary ${n}`).lastInsertRowid);
}
// Stage 2: `max` is the ADVISORY held-model allotment (B10) and alone decides whether a standing pin is a full
// delivered body or a yielded navigation line. `cap` only feeds the retired tier1_budget_cap key, which cannot
// change a selection (pipeline.test.ts); retargeted calls pass 0 for it.
function select(cap: number, max = 25000, key?: string): Promise<InjectionState> {
  return getContext(db, { session_id: 'current', max_tokens: max }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, tier1_budget_ratio: 1, tier1_budget_cap: cap }, key ? { noticeKey: key } : undefined);
}
function actualTools(sessionId = 'current') {
  const manager = new SessionManager();
  const tools = createOpenCodeTools({ db, readDb: db, federationDb: null, embeddingProvider: null,
    sessionManager: manager, projectPath: '/isolated/cp085', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS });
  const context: any = { sessionID: sessionId, messageID: 'actual-tool-carrier', agent: 'associate-gpt',
    abort: new AbortController().signal, metadata() {}, ask: async () => {} };
  return { tools, context, manager };
}
function ownedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cp085-preservation-'));
  ownedRoots.push(root);
  return root;
}

describe('CP-stm-085 P15–P22 — genuine use versus exposure consumers', () => {
  test('two actual rated sessions record two feedback rows; no rating, display or maintenance run writes access or spacing columns (CP-stm-090)', async () => {
    seed(1); seed(2, 'SEARCH_AVAILABLE'); seed(3, 'ALWAYS_LOADED', 10000);
    db.exec('UPDATE state_entries SET avg_session_gap=123,avg_useful_spacing_days=123');
    await select(20);
    expect(db.query('SELECT access_count,last_accessed_at FROM state_entries ORDER BY id').all())
      .toEqual(Array.from({ length: 3 }, () => ({ access_count: 0, last_accessed_at: null })));
    db.exec(`INSERT INTO sessions(id,started_at,last_activity_at,session_index)
      VALUES ('other','2026-10-14 12:00:00','2026-10-14 12:00:00',28)`);
    const manager = new SessionManager();
    for (const sid of ['current', 'other']) {
      const context = manager.getOrCreateSession(db, sid, '/isolated/cp085').context;
      rateRetrieval(db, { entry_id: 'test-project:2', useful_score: 0.8, retrieval_mode: 'context' }, context);
    }
    expect(db.query('SELECT session_id FROM retrieval_feedback WHERE state_entry_id=2 ORDER BY id').all()).toHaveLength(2);
    // The retired spacing task does not run even with its old trigger set, so a planted cached value survives.
    db.exec(`UPDATE state_entries SET avg_session_gap=321,avg_useful_spacing_days=321 WHERE id=2;
      INSERT INTO project_meta(key,value) VALUES ('spacing_recalc_needed','true')`);
    const maintenance = await runProgrammaticMaintenance(db, 28, { budgetMs: 5000 });
    expect(maintenance.tasks_run.some(task => task.startsWith('spacing_recalculation'))).toBe(false);
    const rows = db.query<{ id: number; access_count: number; avg_session_gap: number; avg_useful_spacing_days: number }, []>(
      'SELECT id,access_count,avg_session_gap,avg_useful_spacing_days FROM state_entries ORDER BY id').all();
    expect(rows[1]).toEqual({ id: 2, access_count: 0, avg_session_gap: 321, avg_useful_spacing_days: 321 });
    for (const i of [0, 2]) expect(rows[i]).toEqual({ id: i + 1, access_count: 0, avg_session_gap: 123, avg_useful_spacing_days: 123 });
  });

  test('the deprecated archival helper reads frozen exposure counters: neither display nor a real GET changes its recommendation (CP-stm-090 Q10)', async () => {
    seed(1);
    db.exec(`UPDATE state_entries SET retrieval_strength=0.05,last_accessed_at=datetime('now','-60 days')`);
    const before = db.query('SELECT access_count,last_accessed_at,storage_strength FROM state_entries').get();
    await select(20);
    expect(db.query('SELECT access_count,last_accessed_at,storage_strength FROM state_entries').get()).toEqual(before);
    expect((await identifyArchivalCandidates(db)).map(row => [row.entry_id, row.recommendation]))
      .toEqual([['test-project:1', 'DEMOTE']]);
    const { tools, context } = actualTools();
    const got = JSON.parse(await tools.sams_get_state.execute({ entry_ids: ['test-project:1'] }, context));
    expect(got.entries[0].error).toBeUndefined();
    expect(db.query('SELECT access_count,last_accessed_at,storage_strength FROM state_entries').get()).toEqual(before);
    expect((await identifyArchivalCandidates(db)).map(row => [row.entry_id, row.recommendation]))
      .toEqual([['test-project:1', 'DEMOTE']]);
  });

  test('Scenario C inactivity no longer routes the start: display and a real GET both leave 1.49 (CP-stm-090), and neither promotes a scored fill', async () => {
    seed(1); seed(2, 'SEARCH_AVAILABLE');
    db.exec(`INSERT INTO project_meta(key,value) VALUES ('last_session_start','2026-09-20 00:00:00')`);
    const before = await select(20, 25000, 'before-use');
    // B12 retired the scored fill together with Scenario C's inactivity weights and its storage-strength >= 1.5 gate.
    expect(before.metadata.cold_start_scenario).toBeNull();
    expect(before.tier_1_content.map(row => row.entry_id)).toEqual(['test-project:1']);
    expect(before.tier_2_content).toEqual([]);
    expect(db.query<{ storage_strength: number }, []>('SELECT storage_strength FROM state_entries WHERE id=1').get()!.storage_strength).toBe(1.49);
    const { tools, context } = actualTools();
    await tools.sams_get_state.execute({ entry_ids: ['test-project:2'] }, context);
    const after = await select(20, 25000, 'after-use');
    // Crossing the retired 1.5 cutoff promotes nothing: the entry stays navigation (a recent-change line), never a full body.
    expect(after.tier_2_content).toEqual([]);
    expect(after.tier_1_content.map(row => row.entry_id)).toEqual(['test-project:1']);
    expect(after.metadata.represented_entry_ids).toContain('test-project:2');
    // CP-stm-087 L2 then CP-stm-090 A-W1: no release adds storage_strength per real retrieval.
    expect(db.query<{ storage_strength: number }, []>('SELECT storage_strength FROM state_entries WHERE id=2').get()!.storage_strength).toBe(1.49); // CP-stm-090 A-W1: no family increments storage_strength
  });

  test('real search returns increment nothing (CP-stm-090 A-W1); display makes no transition and CP084 structural classes stay', async () => {
    seed(1, 'SEARCH_AVAILABLE');
    await select(20);
    const { tools, context } = actualTools();
    const result = JSON.parse(await tools.sams_search.execute({ query: 'quasarcue', max_results: 5 }, context));
    expect(result.results.map((row: { entry_id: string }) => row.entry_id)).toEqual(['test-project:1']);
    const entry = db.query<{ access_count: number; last_accessed_at: string | null; storage_strength: number }, []>(
      'SELECT access_count,last_accessed_at,storage_strength FROM state_entries').get()!;
    expect(entry).toEqual({ access_count: 0, last_accessed_at: null, storage_strength: 1.49 });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM injection_log WHERE injection_type = 'mode3_retrieval'").get()!.n).toBe(1);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM transition_counts').get()!.n).toBe(0);
    const candidates = await getMaintenanceCandidates(db);
    // CP-stm-102 C-7: the seventh key is the carried_unrenewed class; this fixture holds no carried rating, so it is empty.
    // CP-stm-118 §2.3 adds the three standing-limit keys; this fixture holds no limit, so they are empty.
    // CP-stm-119 C3 adds the maintenance key; this fixture holds no to-do or limit, so both kinds are empty.
    expect(Object.keys(candidates).sort()).toEqual([
      'awaiting_summary', 'carried_unrenewed', 'fragment_cluster', 'high_merge_generation', 'identical_content', 'long_by_design',
      'long_limits', 'maintenance', 'oversized', 'scoped_without_triggers', 'untagged_limits',
    ]);
    expect(candidates.carried_unrenewed).toEqual({ count: 0, items: [] });
    expect([candidates.long_limits, candidates.untagged_limits, candidates.scoped_without_triggers]).toEqual([{ count: 0, items: [] }, 0, 0]);
    expect(candidates.maintenance).toEqual({ todos: { count: 0, ids: [] }, limits: { count: 0, ids: [] }, notice: 'unknown' });
  });
});

describe('CP-stm-085 P31/P32/P35 — held awareness, novelty and marker boundaries', () => {
  test('same-ID keyword and semantic novelty distinguish listed/index navigation from full held bodies', async () => {
    expect(vecAvailable).toBe(true);
    const first = seed(1), duplicate = seed(2, 'SEARCH_AVAILABLE'), distinct = seed(3, 'SEARCH_AVAILABLE');
    const vector = new Float32Array(768); vector[0] = 1;
    const other = new Float32Array(768); other[1] = 1;
    for (const id of [first, duplicate]) db.prepare('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(id, vector);
    db.prepare('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(distinct, other);
    // CP-stm-106 G1 (§2.4.4): Mode-2 semantic novelty compares only vectors with provenance in the table's space.
    attestTestVectors(db, 'vec_state_entries', [first, duplicate, distinct]);
    const manager = new SessionManager();
    const context = manager.getOrCreateSession(db, 'current', '/isolated/cp085').context;
    const provider = new MockEmbeddingProvider();
    // A tiny held-model allotment (max 20) yields the only pin to a navigation line, so nothing is delivered or held.
    const listed = await select(0, 20);
    expect(listed.tier_1_content).toEqual([]);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    const detected = detectStimulus(db, ['quasarcue state modelling'], context);
    expect(detected.map(row => row.entry_id)).toContain('test-project:1');
    const scored = detected.filter(row => row.id !== first).map(row => ({ ...scoreActivation(row, context), effective_activation: 1 }));
    expect(applyGates(db, scored, context, provider, true).map(row => row.entry_id).sort()).toEqual(['test-project:2', 'test-project:3']);
    // A roomy allotment makes the pin finally full (the retired cap 20 no longer decides): delivered, and held for this session.
    const full = await select(20, 25000);
    expect(full.tier_1_content.map(row => row.entry_id)).toEqual(['test-project:1']);
    expect(full.tier_2_content).toEqual([]);
    expect(detectStimulus(db, ['quasarcue state modelling'], context).map(row => row.entry_id)).not.toContain('test-project:1');
    expect(applyGates(db, scored, context, provider, true).map(row => row.entry_id)).toEqual(['test-project:3']);
    expect(db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM injection_log WHERE injection_type IN ('activation','critical_monitor')`).get()!.n).toBe(0);
  });

  test('default-off/all-off remains silent; opt-in trigger/keyword activation logs its own category without start credit', async () => {
    seed(1);
    await select(0, 20); // tiny allotment: the pin is navigation only, so nothing is delivered or held and activation may still surface it
    const context = new SessionManager().getOrCreateSession(db, 'current', '/isolated/cp085').context;
    context.session_injected = true;
    const disabled = await checkActivation(db, 'quasarcue state modelling', 'user', context, undefined, undefined,
      null, 'disabled', false, undefined, false);
    expect(disabled).toBeNull();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    const enabled = await checkActivation(db, 'quasarcue state modelling', 'user', context, undefined, undefined,
      null, 'trigger', false, undefined, false);
    expect(enabled?.entries.map(row => row.entry_id)).toEqual(['test-project:1']);
    expect(db.query('SELECT injection_type FROM injection_log').all()).toEqual([{ injection_type: 'activation' }]);
    expect(db.query('SELECT access_count,storage_strength FROM state_entries').get()).toEqual({ access_count: 0, storage_strength: 1.49 });
  });

  test('new selected/escaped-project and old session wrappers strip only their paired content, not authored confusable text', async () => {
    seed(1);
    const state = await select(20);
    const modern = formatStateBlock(state);
    const old = '<sams:state project="old" session="2026-10-01" entries="1">\nOld state\n</sams:state>';
    const authored = 'authored ## body <entry id="not-a-notice"> source sams:state wording';
    expect(stripSAMSMarkers(`${authored}\n${modern}\n${old}\n${authored}`)).toBe(`${authored}\n\n\n${authored}`);
  });
});

describe('CP-stm-085 P33/P36/P37 — notification and historical delivery channels', () => {
  test('real two-UUID notifications survive both zero-full wrappers; sender fallback/read flags and frozen replay stay truthful', async () => {
    const root = ownedRoot();
    const fed = openFederation(root);
    const own = '11111111-1111-1111-1111-111111111111', other = '22222222-2222-2222-2222-222222222222';
    const sender = '33333333-3333-3333-3333-333333333333';
    try {
      registerProject(fed, own, join(root, 'own'), 'Own');
      registerProject(fed, other, join(root, 'other'), 'Other');
      registerProject(fed, sender, join(root, 'sender'), 'Sender');
      db.prepare('INSERT INTO project_meta(key,value) VALUES (?,?)').run('project_uuid', own);
      fed.prepare(`INSERT INTO cross_project_notifications(from_project_id,to_project_id,notification_type,content)
        VALUES (?,?,'info',?)`).run(sender, own, 'Local notification');
      fed.prepare(`INSERT INTO cross_project_notifications(from_project_id,to_project_id,notification_type,content)
        VALUES (?,?,'info',?)`).run(sender, other, 'Other target');
      // Name resolution failure keeps the source UUID rather than failing selection.
      fed.exec('ALTER TABLE projects RENAME COLUMN name TO unavailable_name');
      const state = await getContext(db, { session_id: 'current' }, undefined, undefined, fed, CONFIG_DEFAULTS);
      expect(state.tier_1_content).toEqual([]); expect(state.tier_2_content).toEqual([]);
      expect(state.notifications.map(row => [row.from_project, row.content])).toEqual([[sender, 'Local notification']]);
      const block = formatStateBlock(state);
      expect(state.metadata.tokens_used).toBe(block.length / 4);
      const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
        projectPath: root, resolvedConfig: CONFIG_DEFAULTS });
      const host = handler as unknown as { formatStartBlock(s: InjectionState): string; formatInjectionPayload(s: InjectionState): string | null };
      expect(host.formatStartBlock(state)).toBe(block); expect(host.formatInjectionPayload(state)).toBe(block);
      expect(fed.query<{ to_project_id: string; read: number }, []>('SELECT to_project_id,read FROM cross_project_notifications ORDER BY id').all())
        .toEqual([{ to_project_id: own, read: 1 }, { to_project_id: other, read: 0 }]);
      expect(formatStateBlock(state)).toBe(block);
      const next = await getContext(db, { session_id: 'current' }, undefined, undefined, fed, CONFIG_DEFAULTS);
      expect(next.notifications).toEqual([]);
    } finally { fed.close(); }
  });

  for (const full of [true, false]) test(`orphan boundary keeps ${full ? 'MAX full-row time' : 'start+1h without rows'}, and Stage 2 recent changes list the later creation under either boundary`, async () => {
    seed(1);
    db.exec(`UPDATE sessions SET started_at='2026-10-14 08:00:00',last_activity_at='2026-10-14 08:10:00' WHERE id='current'`);
    await select(0, full ? 25000 : 20); // B10: the allotment, not the retired cap, decides whether pin 1 is a finally-full delivered body
    db.exec(`UPDATE injection_log SET injected_at='2026-10-14 08:10:00' WHERE session_id='current'`);
    seed(2, 'SEARCH_AVAILABLE'); // not ARCHIVE: B7 excludes current ARCHIVE entries from recent changes
    db.exec(`UPDATE state_entries SET created_at='2026-10-14 08:30:00',modified_at='2026-10-14 08:30:00' WHERE id=2`);
    expect(new SessionManager().closeOrphanSessions(db)).toBe(1);
    const ended = db.query<{ ended_at: string }, []>(`SELECT ended_at FROM sessions WHERE id='current'`).get()!.ended_at;
    expect(ended).toBe(full ? '2026-10-14 08:10:00' : '2026-10-14 09:00:00');
    db.exec(`INSERT INTO sessions(id,started_at,last_activity_at,session_index) VALUES ('next','2026-10-14 10:00:00','2026-10-14 12:00:00',26)`);
    const next = await getContext(db, { session_id: 'next' });
    expect(next.metadata.session_boundary).toBe(ended);
    // B7 recent changes ignore the previous-session boundary (Stage 1 listed :2 only when the boundary was 08:10).
    expect(next.delta_summary).toBeNull();
    expect(next.snapshot!.recent.some(row => row.entry_id === 'test-project:2')).toBe(true);
  });

  test('actual backup/readback retains old plain and new confirmed carrier rows plus unique history, without purge', async () => {
    seed(1);
    db.exec(`INSERT INTO sessions(id,started_at,last_activity_at,session_index) VALUES ('old','2026-10-01','2026-10-01',24);
      INSERT INTO injection_log(session_id,state_entry_id,injection_type,content_hash,still_in_context)
        VALUES ('old',1,'initial','old-raw-hash',0);
      INSERT INTO state_history(state_entry_id,sequence_number,field_changed,old_value,new_value,actor_type)
        VALUES (1,1,'content','irreplaceable old body','quasarcue state modelling guide 1','agent')`);
    await select(20, 25000, 'confirmed-start');
    expect(confirmNoticeRows(db, 'current', 'confirmed-start')).toBe(1);
    const logs = db.query('SELECT * FROM injection_log ORDER BY id').all();
    const history = db.query('SELECT * FROM state_history ORDER BY id').all();
    const root = ownedRoot();
    const backup = await performBackup(db, 25, { ...getDefaultBackupConfig(), backupPath: root, brotliMaxSize: 0 }, root, vecAvailable, true);
    expect(backup).not.toBeNull();
    const restored = new Database(backup!.path, { readonly: true });
    try {
      expect(restored.query('SELECT * FROM injection_log ORDER BY id').all()).toEqual(logs);
      expect(restored.query('SELECT * FROM state_history ORDER BY id').all()).toEqual(history);
      expect(db.query('SELECT * FROM injection_log ORDER BY id').all()).toEqual(logs);
    } finally { restored.close(); }
  });
});
