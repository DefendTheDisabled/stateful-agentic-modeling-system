/**
 * CP-stm-090 U1 write cleanup (§8 T-W1–T-W5, T-W7, T-W8): reads and ratings change no legacy
 * counter, transitions are not recorded, the legacy-counter note travels with the counters, maintenance
 * no longer runs the spacing or passive-decay tasks, and co-activation still feeds include_related.
 * Each case has a confusable negative that requires the opposite result.
 * Author: Partner-Opus 2026-10-18 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { getState, LEGACY_COUNTERS_NOTE } from '../../src/read/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { writeEntry } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import type { SessionContext } from '../../src/types.js';

const SAMS_ROOT = join(import.meta.dir, '..', '..');
let db: Database;

beforeEach(() => {
  db = createTestDb().db;
  seedProjectMeta(db);
  // Mode-3 preflight resolves only addressable <project>:<n> IDs (the golden fixtures' test-entry-NNN do not resolve).
  for (const n of [1, 2, 3, 4, 5]) db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, injection_priority, actor_type,
    storage_strength, access_count, last_accessed_at, twu, twem, created_at, modified_at)
    VALUES (?, 'observation', ?, ?, 'SEARCH_AVAILABLE', 'agent', 1.49, 7, '2026-09-01 00:00:00', 1.5, 2.5, '2026-10-01 00:00:00', '2026-10-13 12:00:00')`)
    .run(`test-project:${n}`, `Fixture ${n}`, `CP-stm-090 cleanup fixture body ${n} about test retrieval`);
  db.exec(`INSERT INTO sessions(id, started_at, last_activity_at, session_index)
    VALUES ('current', '2026-10-14 11:59:00', '2026-10-14 12:00:00', 25)`);
});
afterEach(() => cleanupDb(db));

/** Every state_entries column of every row: a read or rating must leave all of it unchanged. */
const rows = () => JSON.stringify(db.query('SELECT * FROM state_entries ORDER BY id').all());
const count = (sql: string) => db.query<{ n: number }, []>(sql).get()!.n;
const ctx = (messageID = 'carrier'): any => ({ sessionID: 'current', messageID, agent: 'associate-gpt',
  abort: new AbortController().signal, metadata() {}, ask: async () => {} });
const nativeTools = () => createOpenCodeTools({ db, readDb: db, federationDb: null, embeddingProvider: null,
  sessionManager: new SessionManager(), projectPath: '/isolated/cp090', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS });
const session: SessionContext = {
  session_id: 'current', project_path: '/isolated/cp090', session_index: 25, session_injected: true,
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0,
  context_peak_pct: null, last_activity_at: '2026-10-14T12:00:00', recent_term_windows: new Map(), recentTurns: [],
  last_critical_check_at: null, message_count: 0,
};
const scaffold = (name: string) => createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: session })
  .find(tool => tool.name === name)!;

describe('T-W1 Mode-3 reads write injection_log only', () => {
  test('native get_state and search change no state_entries byte; carrier rows are written', async () => {
    const before = rows();
    const tools = nativeTools();
    const got = JSON.parse(await tools.sams_get_state.execute({ entry_ids: ['test-project:1', 'test-project:3'] }, ctx()));
    expect(got.entries.filter((entry: { error?: unknown }) => !entry.error)).toHaveLength(2);
    await tools.sams_search.execute({ query: 'test' }, ctx());
    expect(rows()).toBe(before);
    expect(count("SELECT COUNT(*) AS n FROM injection_log WHERE injection_type = 'mode3_retrieval' AND carrier_message_id = 'carrier'"))
      .toBeGreaterThanOrEqual(2);
  });

  test('the scaffold get_state writes plain rows and no state_entries byte', async () => {
    const before = rows();
    await scaffold('sams_get_state').handler({ entry_ids: ['test-project:1'] });
    expect(rows()).toBe(before);
    expect(count("SELECT COUNT(*) AS n FROM injection_log WHERE injection_type = 'mode3_retrieval' AND carrier_message_id IS NULL")).toBe(1);
  });

  test('negative: an inactive entry fetched alone is refused and logs nothing', async () => {
    db.exec("UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = 'test-project:1'");
    const before = rows();
    const got = JSON.parse(await nativeTools().sams_get_state.execute({ entry_ids: ['test-project:1'] }, ctx()));
    expect(got.entries[0].error).toBeDefined();
    expect(rows()).toBe(before);
    expect(count('SELECT COUNT(*) AS n FROM injection_log')).toBe(0);
  });
});

describe('T-W2 AUDN REINFORCE keeps its live effects only', () => {
  test('times_derived +1 and confidence rises; access_count, last_accessed_at and storage_strength unchanged', async () => {
    const provider = new MockEmbeddingProvider();
    const first = await writeEntry(db, { type: 'observation', content: 'CP-stm-090 reinforcement fixture with distinctive wording.' }, provider);
    const pick = () => db.query<Record<string, unknown>, [string]>(
      'SELECT times_derived, confidence, confidence_source, access_count, last_accessed_at, storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(first.entry_id)!;
    const before = pick();
    const again = await writeEntry(db, { type: 'observation', content: 'CP-stm-090 reinforcement fixture with distinctive wording.' }, provider);
    expect(again.action).toBe('REINFORCE');
    const after = pick();
    expect(after.times_derived).toBe((before.times_derived as number) + 1);
    expect(after.confidence as number).toBeGreaterThan(before.confidence as number);
    expect(after.confidence_source).toBe('bayesian');
    // Negative: the retired counters do not move with it.
    expect({ a: after.access_count, l: after.last_accessed_at, s: after.storage_strength })
      .toEqual({ a: before.access_count, l: before.last_accessed_at, s: before.storage_strength });
  });
});

describe('T-W3 transitions are not recorded', () => {
  test('native and scaffold get_state of [a, b] add no transition_counts row', async () => {
    await nativeTools().sams_get_state.execute({ entry_ids: ['test-project:1', 'test-project:3'] }, ctx());
    await scaffold('sams_get_state').handler({ entry_ids: ['test-project:3', 'test-project:5'] });
    expect(count('SELECT COUNT(*) AS n FROM transition_counts')).toBe(0);
  });

  test('negative: existing transition rows are kept, untouched', async () => {
    db.exec("INSERT INTO transition_counts (from_entry_id, to_entry_id, count, last_seen_at) VALUES ('test-project:1', 'test-project:3', 4, '2026-10-01 00:00:00')");
    await nativeTools().sams_get_state.execute({ entry_ids: ['test-project:1', 'test-project:3'] }, ctx());
    expect(db.query('SELECT from_entry_id, to_entry_id, count, last_seen_at FROM transition_counts').all())
      .toEqual([{ from_entry_id: 'test-project:1', to_entry_id: 'test-project:3', count: 4, last_seen_at: '2026-10-01 00:00:00' }]);
  });
});

describe('T-W4 the legacy-counter note travels with the counters (Q16)', () => {
  test('native include_scoring: true returns counters and the note', async () => {
    const got = JSON.parse(await nativeTools().sams_get_state.execute({ entry_ids: ['test-project:1'], include_scoring: true }, ctx()));
    expect(got.legacy_counters).toBe(LEGACY_COUNTERS_NOTE);
    expect(got.entries[0]).toHaveProperty('storage_strength');
    expect(got.entries[0]).toHaveProperty('negative_feedback_count');
  });

  test('raw getState and the scaffold return the note; an all-error result does not', async () => {
    expect(getState(db, { entry_ids: ['test-project:1'] }).legacy_counters).toBe(LEGACY_COUNTERS_NOTE);
    const viaScaffold = await scaffold('sams_get_state').handler({ entry_ids: ['test-project:1'] }) as { legacy_counters?: string };
    expect(viaScaffold.legacy_counters).toBe(LEGACY_COUNTERS_NOTE);
    expect(getState(db, { entry_ids: ['test-project:999'] })).not.toHaveProperty('legacy_counters');
  });

  test('negative: native include_scoring omitted removes counters and the note', async () => {
    const got = JSON.parse(await nativeTools().sams_get_state.execute({ entry_ids: ['test-project:1'] }, ctx()));
    expect(got).not.toHaveProperty('legacy_counters');
    expect(got.entries[0]).not.toHaveProperty('storage_strength');
    expect(got.entries[0]).not.toHaveProperty('twu');
  });

  test('the include_scoring description names the counters as legacy', () => {
    const description = (nativeTools().sams_get_state.args as any).include_scoring.description as string;
    expect(description).toContain('legacy scoring counters');
    expect(description).toContain('which this build no longer updates');
  });
});

describe('T-W5 maintenance no longer runs spacing recalculation or passive decay', () => {
  test('a due run with the old triggers set changes no TWU/TWEM or spacing value', async () => {
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('spacing_recalc_needed', 'true')");
    db.exec(`UPDATE state_entries SET twu = 2.5, twem = 3.0, last_twu_session_index = 1, avg_session_gap = 4.25,
      access_count = 5, last_accessed_at = datetime('now') WHERE entry_id = 'test-project:1'`);
    const pick = () => db.query('SELECT twu, twem, last_twu_session_index, avg_session_gap, avg_useful_spacing_days FROM state_entries ORDER BY id').all();
    const before = pick();
    const result = await runProgrammaticMaintenance(db, 40, { budgetMs: 60_000 });
    expect(pick()).toEqual(before);
    const names = [...result.tasks_run, ...result.tasks_skipped].map(task => task.split(':')[0]);
    expect(names).not.toContain('spacing_recalculation');
    expect(names).not.toContain('passive_decay');
    expect(names).toContain('coactivation_ttl_pruning');
    expect(names).toContain('federation_project_pruning');
  });

  test('negative: an exhausted budget names the tasks it skipped truthfully', async () => {
    const result = await runProgrammaticMaintenance(db, 40, { budgetMs: 0 });
    expect(result.tasks_skipped).toContain('federation_project_pruning');
    expect(result.tasks_skipped).not.toContain('passive_decay');
    expect(result.tasks_skipped).not.toContain('spacing_recalculation');
  });
});

describe('T-W7 co-activation still feeds include_related', () => {
  test('two ratings of 0.4 or more in one session pair the entries', () => {
    rateRetrieval(db, { entry_id: 'test-project:1', useful_score: 0.8, retrieval_mode: 'context' }, session);
    rateRetrieval(db, { entry_id: 'test-project:3', useful_score: 0.4, retrieval_mode: 'context' }, session);
    const related = getState(db, { entry_ids: ['test-project:1'], include_related: true }).entries[0].related_entries;
    expect(related.map((entry: { entry_id: string }) => entry.entry_id)).toContain('test-project:3');
  });

  test('negative: a 0.3 rating creates no pair', () => {
    rateRetrieval(db, { entry_id: 'test-project:1', useful_score: 0.8, retrieval_mode: 'context' }, session);
    rateRetrieval(db, { entry_id: 'test-project:3', useful_score: 0.3, retrieval_mode: 'context' }, session);
    expect(count('SELECT COUNT(*) AS n FROM coactivation_pairs')).toBe(0);
  });
});

describe('T-W8 write census: no production statement writes a retired counter', () => {
  const RETIRED = ['storage_strength', 'access_count', 'last_accessed_at', 'access_utility_sum', 'twu', 'twem',
    'last_twu_session_index', 'negative_feedback_count', 'last_useful_accessed_at', 'last_useful_accessed_session_index',
    'avg_session_gap', 'avg_useful_spacing_days', 'avg_access_spacing_days'];
  // Creation defaults (INSERT column lists), schema DDL and migration bodies are allowed; assignments are not.
  const ALLOWED = new Set(['src/core/migrations.ts', 'src/core/schema.ts']);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== 'templates') walk(path); }
      else if (path.endsWith('.ts')) files.push(path);
    }
  };
  walk(join(SAMS_ROOT, 'src'));
  const assignment = new RegExp(`\\b(${RETIRED.join('|')})\\s*=\\s*(?!=)`, 'u');

  test('no SQL assignment of a retired column outside schema and migrations', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(SAMS_ROOT, file).replaceAll('\\', '/');
      if (ALLOWED.has(rel)) continue;
      const sqlSpans = readFileSync(file, 'utf8').match(/`[^`]*`/gu) ?? [];
      for (const span of sqlSpans) if (/\bUPDATE\b/u.test(span) && assignment.test(span)) offenders.push(`${rel}: ${span.slice(0, 80)}`);
    }
    expect(offenders).toEqual([]);
  });

  test('negative: the census sees the migration that does assign them (the check can see an assignment)', () => {
    const migrations = readFileSync(join(SAMS_ROOT, 'src/core/migrations.ts'), 'utf8').match(/`[^`]*`/gu) ?? [];
    expect(migrations.some(span => /\bUPDATE\b/u.test(span) && assignment.test(span))).toBe(true);
  });

  test('before/after row snapshots across search, get, local rating and REINFORCE leave retired columns unchanged', async () => {
    const provider = new MockEmbeddingProvider();
    const written = await writeEntry(db, { type: 'observation', content: 'Census fixture entry for CP-stm-090 write snapshots.' }, provider);
    const retired = () => JSON.stringify(db.query(`SELECT id, ${RETIRED.join(', ')} FROM state_entries ORDER BY id`).all());
    const before = retired();
    const tools = nativeTools();
    await tools.sams_search.execute({ query: 'census fixture' }, ctx());
    await tools.sams_get_state.execute({ entry_ids: [written.entry_id, 'test-project:1'] }, ctx());
    for (const score of [0.9, 0.5, 0.2, 0.0]) rateRetrieval(db, { entry_id: written.entry_id, useful_score: score, retrieval_mode: 'search' }, session);
    await writeEntry(db, { type: 'observation', content: 'Census fixture entry for CP-stm-090 write snapshots.' }, provider);
    await runProgrammaticMaintenance(db, 60, { budgetMs: 60_000 });
    expect(retired()).toBe(before);
  });
});
