/** CP-stm-113: real wrappers, nonfatal recording, independent A2/status/console population, retention and append cost. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyConnectionPragmas } from '../../src/core/database.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS, resolveConfig } from '../../src/plugin/config.js';
import * as observations from '../../src/plugin/search-observations.js';
import * as files from '../../src/files/search.js';
import { retainFileSearchObservations, fileSearchObservationAge } from '../../src/plugin/file-search-retention.js';
import { fileSearchRegime } from '../../src/plugin/file-search-regime.js';
import { initialiseFileSourceReadiness } from '../../src/files/source-state.js';
import { getStatus } from '../../src/read/status.js';
import { projectConsole } from '../../src/console/console.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { applySchema } from '../../src/core/schema.js';
import type { FileSearchOutput, SessionContext } from '../../src/types.js';

const UUID = 'c1130000-0000-4000-8000-000000000001';
const REMOTE = 'c1130000-0000-4000-8000-000000000002';
const open: Database[] = [], dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* already closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* supervisor retries owned roots */ } }
});
function fixture() {
  const db = new Database(':memory:'); open.push(db);
  applyConnectionPragmas(db);
  const { migrationResult } = initializeProjectDatabase(db);
  expect(migrationResult.success).toBe(true);
  seedProjectMeta(db, 'cp113');
  db.query("INSERT INTO project_meta(key,value) VALUES('project_uuid',?)").run(UUID);
  initialiseFileSourceReadiness(db);
  const host = new Database(':memory:'); open.push(host);
  host.exec("CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT); INSERT INTO session VALUES('root',NULL),('child','root')");
  const ctx = { sessionID: 'child', messageID: 'message', agent: 'partner-gpt', callID: 'host-call',
    directory: 'cp113', worktree: 'cp113', abort: new AbortController().signal, metadata() {}, async ask() {} };
  const context = { session_id: 'child' } as SessionContext;
  const native = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(),
    sessionDb: host, projectPath: 'cp113', federationDb: null, resolvedConfig: CONFIG_DEFAULTS });
  const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionDb: host,
    sessionContext: context, resolvedConfig: CONFIG_DEFAULTS }).find(t => t.name === 'file_search')!;
  return { db, host, ctx, native, bridge };
}
function output(long = false): FileSearchOutput {
  return { results: [{ project_id: 'cp113', file_path: 'case.md', section_heading: 'Claim 🧭', chunk_content: long ? 'claim 🧭 '.repeat(2000) : 'claim 🧭 facts',
    line_start: 3, line_end: 5, source_start_utf16: 20, source_end_utf16: 40, score: 0.75, match_type: 'keyword',
    file_category: 'project_file', write_authority: 'project' }], total_matches: 1, truncated: false };
}
const events = (db: Database) => db.query<any, []>('SELECT * FROM file_search_observations ORDER BY event_seq').all();
const payload = (db: Database) => JSON.parse(events(db).at(-1).payload_json);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

describe('CP113 wrappers', () => {
  for (const surface of ['native', 'mcp_bridge'] as const) {
    test(`${surface}: bytes identical with recording on, off and forced to fail; hashes and identity captured once`, async () => {
      const { db, native, bridge, ctx } = fixture();
      const raw = output(true), search = spyOn(files, 'executeFileSearchAsync').mockResolvedValue(raw);
      const call = async () => surface === 'native'
        ? native.file_search.execute({ query: 'claim' } as never, ctx as never)
        : JSON.stringify(await bridge.handler({ query: 'claim' }));
      try {
        const beforeA2 = { ...observations.searchObservationProcessCounters };
        const on = await call();
        expect(events(db)).toHaveLength(1);
        const row = events(db)[0], p = payload(db);
        expect(row).toMatchObject({ owner_project_uuid: UUID, executor_session_id: 'child', root_session_id: 'root', payload_version: 3 }); // CP-stm-125 F; CP-stm-132 v3 adds request.off_space
        expect(JSON.parse(row.root_evidence_json)).toMatchObject({ status: 'root', chain: ['child', 'root'] });
        expect(row.executor_message_id).toBe(surface === 'native' ? 'message' : null);
        expect(row.observed_agent_id).toBe(surface === 'native' ? 'partner-gpt' : null);
        expect(row.host_call_id).toBe(surface === 'native' ? 'host-call' : null);
        expect(p.surface).toBe(surface);
        expect(p.page[0]).toMatchObject({ rank: 1, source_start_utf16: 20, source_end_utf16: 40,
          section_heading_sha256: hash(raw.results[0].section_heading!), chunk_sha256: hash(raw.results[0].chunk_content),
          section_heading_units: raw.results[0].section_heading!.length, chunk_units: raw.results[0].chunk_content.length });
        expect(p.produced.utf8_bytes).toBe(Buffer.byteLength(on));
        expect(row.stored_payload_bytes).toBe(Buffer.byteLength(row.payload_json));
        const noRecord = spyOn(observations, 'recordFileSearchObservation').mockReturnValue(false);
        let off: string;
        try { off = await call(); } finally { noRecord.mockRestore(); }
        const lost = observations.fileSearchObservationProcessCounters.lost;
        db.exec("CREATE TRIGGER fail_file_record BEFORE INSERT ON file_search_observations BEGIN SELECT RAISE(ABORT,'forced'); END");
        const failed = await call();
        expect(off!).toBe(on); expect(failed).toBe(on);
        expect(events(db)).toHaveLength(1);
        expect(observations.fileSearchObservationProcessCounters.lost).toBe(lost + 1);
        expect(observations.searchObservationProcessCounters).toEqual(beforeA2);
      } finally { search.mockRestore(); }
    });
  }

  test('native JSON error preserved; bridge rethrows the identical error object; both record error code', async () => {
    const { db, native, bridge, ctx } = fixture();
    const error = Object.assign(new Error('opaque failure'), { code: 'CP113_TEST' });
    const search = spyOn(files, 'executeFileSearchAsync').mockRejectedValue(error);
    try {
      expect(await native.file_search.execute({ query: 'bad' } as never, ctx as never)).toBe(JSON.stringify({ error: 'opaque failure' }));
      let caught: unknown;
      try { await bridge.handler({ query: 'bad' }); } catch (e) { caught = e; }
      expect(caught).toBe(error);
      expect(events(db).map(e => JSON.parse(e.payload_json).error_code)).toEqual(['CP113_TEST', 'CP113_TEST']);
      expect(events(db).every(e => JSON.parse(e.payload_json).page.length === 0)).toBe(true);
    } finally { search.mockRestore(); }
  });

  test('original request, location presentation, query loss and cross-project source facts retained without raw text', () => {
    const { db } = fixture(), raw = output(true);
    raw.sources = { mode: 'all', searched: [{ project: 'cp113', project_id: UUID, search: 'keyword', meaning: { status: 'skipped', reason: 'checking' } }],
      not_searched: [{ given: 'missing', reason: 'unavailable' }] };
    raw.meaning_skipped = { reason: 'query_embedding_missed' };
    observations.recordFileSearchObservation({ db, sessionDb: null, ownerProjectUuid: UUID, executorSessionId: null,
      executorMessageId: null, observedAgentId: null, surface: 'native' }, { args: { query: 'claim', cross_project: true },
      effectiveMaxResults: 8, result: raw, text: 'presented', errorCode: null, startedAtMs: Date.now(),
      presentation: { locations: [0], residual: false, budget: 8192 }, regime: { plugin_version: 'test' } });
    const p = payload(db);
    expect(p.sources).toEqual(raw.sources); expect(p.meaning_skipped).toEqual(raw.meaning_skipped);
    expect(p.page[0].shown).toBe('location'); expect(p.request.values).toEqual({ query: 'claim', cross_project: true });
    expect(events(db)[0].payload_json).not.toContain(raw.results[0].chunk_content);
  });

  test('caller transaction is not disturbed; preparation loss stays separate from A2', () => {
    const { db } = fixture();
    const a2 = { ...observations.searchObservationProcessCounters }, lost = observations.fileSearchObservationProcessCounters.lost;
    db.exec('BEGIN');
    expect(observations.appendFileSearchObservation(db, null, { ownerProjectUuid: UUID, executorSessionId: null,
      executorMessageId: null, observedAgentId: null, startedAtMs: 1, producedAtMs: 2, payload: {} })).toBe(false);
    expect(db.inTransaction).toBe(true); db.exec('ROLLBACK');
    observations.observeNonfatally(() => { throw new TypeError('no raw message'); }, observations.fileSearchObservationProcessCounters);
    expect(observations.fileSearchObservationProcessCounters.lost).toBe(lost + 2);
    expect(observations.searchObservationProcessCounters).toEqual(a2);
  });

  test('actual native local search records an empty result; A2 figures and console are byte-identical', async () => {
    const { db, native, ctx } = fixture();
    const deps = { readDb: db, federationDb: null, projectPath: 'cp113', embeddingProvider: null };
    const before = await getStatus(deps, {}), consoleBefore = JSON.stringify(projectConsole(db, {}, 7, 1_792_000_000_000));
    const a2 = { ...observations.searchObservationProcessCounters };
    const text = await native.file_search.execute({ query: 'absentword' } as never, ctx as never);
    expect(JSON.parse(text).results).toEqual([]); expect(events(db)).toHaveLength(1);
    const after = await getStatus(deps, {});
    expect((after.projects[0] as any).search).toEqual((before.projects[0] as any).search);
    expect(JSON.stringify(projectConsole(db, {}, 7, 1_792_000_000_000))).toBe(consoleBefore);
    expect(observations.searchObservationProcessCounters).toEqual(a2);
    expect((after.projects[0] as any).file_search_observations.retained.rows).toBe(1);
    expect((after.projects[0] as any).file_search_observations.observation).toContain('does not restore deleted rows');
  });
});

describe('CP113 regime and calibration', () => {
  test('regime reads remote declarations/legacy decisions and CP111 generation; no unknown is promoted to a space', () => {
    const { db } = fixture();
    const dir = createIsolatedTestDir('cp113-regime'); dirs.push(dir);
    mkdirSync(join(dir, '.state'));
    const remote = new Database(join(dir, '.state', 'sams.db')); open.push(remote);
    applySchema(remote); seedProjectMeta(remote, 'remote');
    remote.query("INSERT INTO project_meta(key,value) VALUES('project_uuid',?)").run(REMOTE);
    initialiseFileSourceReadiness(remote);
    remote.exec("INSERT INTO vector_table_spaces(vec_table,space_id,legacy_label) VALUES('vec_project_files',NULL,'legacy-file-space')");
    const fed = openFederation(dir); open.push(fed);
    registerProject(fed, REMOTE, dir, 'remote');
    const raw = output(); raw.sources = { mode: 'all', searched: [{ project: 'remote', project_id: REMOTE, search: 'keyword' }] };
    const regime = fileSearchRegime(db, fed, UUID, raw) as any;
    expect(regime.plugin_version).toBe('0.1.0'); expect(regime.sampled).toBe('after_output');
    // CP-stm-125 F (payload 2): the table's space records carry the table's name, not `embedding`.
    expect(regime.projects[0]).toMatchObject({ project_id: REMOTE,
      vec_project_files_space_records: { declaration: { space_id: null, legacy_label: 'legacy-file-space' } },
      layout: { layout_version: 2, layout_generation: 0 } });
    expect('embedding' in regime.projects[0]).toBe(false);
    raw.sources.searched.push({ project: 'gone', project_id: 'gone', search: 'keyword' });
    expect((fileSearchRegime(db, fed, UUID, raw) as any).projects.some((p: any) => p.project_id === 'gone' && p.unknown)).toBe(true);
  });

  test('retention limits use ordinary project-over-global config resolution, rounded and bounded, with one defaults home', () => {
    const dir = createIsolatedTestDir('cp113-config'); dirs.push(dir);
    mkdirSync(join(dir, 'opencode'));
    const global = join(dir, 'opencode', 'sams.json');
    writeFileSync(global, JSON.stringify({ file_search_observation_active_days: 90, file_search_observation_min_rows: 700 }));
    writeFileSync(join(dir, 'sams.json'), JSON.stringify({ file_search_observation_active_days: 12.9, file_search_observation_min_rows: -5 }));
    const config = resolveConfig(dir, { ...process.env, XDG_CONFIG_HOME: dir, OPENCODE_CONFIG_DIR: '' });
    expect(config.file_search_observation_active_days).toBe(12);
    expect(config.file_search_observation_min_rows).toBe(1);
  });
});

function addCalls(db: Database, n: number, at: number, surface = 'native', regime = 'r1') {
  for (let i = 0; i < n; i++) expect(observations.appendFileSearchObservation(db, null, { ownerProjectUuid: UUID,
    executorSessionId: null, executorMessageId: null, observedAgentId: null, startedAtMs: at, producedAtMs: at,
    payload: { surface, regime: { id: regime }, sources: { mode: i % 2 ? 'local' : 'all' },
      page: i % 3 ? [{}] : [], error_code: i % 7 ? null : 'Error', presentation: { locations: i % 5 ? [] : [0] } } })).toBe(true);
}
function activeDays(db: Database, count: number, start: number) {
  for (let i = 0; i < count; i++) db.query('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(`s${i}`, new Date(start + i * 86_400_000).toISOString());
}
describe('CP113 retention', () => {
  const start = Date.UTC(2024, 0, 1), now = start + 1000 * 86_400_000;
  test('unopened calendar time ages nothing; newest 500 survive; rollup is exact, regime-separated and idempotent; A2 untouched', async () => {
    const { db } = fixture();
    activeDays(db, 1, start); addCalls(db, 520, start, 'native', 'r1'); addCalls(db, 20, start, 'mcp_bridge', 'r2');
    observations.appendSearchObservation(db, null, { kind: 'search', ownerProjectUuid: UUID, executorSessionId: null,
      executorMessageId: null, observedAgentId: null, startedAtMs: start, producedAtMs: start, payload: {} });
    const a2 = db.query('SELECT * FROM search_observations').all(), a2meta = db.query('SELECT * FROM search_observation_meta').all();
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(0);
    expect(fileSearchObservationAge(db, start, now)).toBe(0);
    for (let i = 1; i < 181; i++) db.query('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(`s${i}`, new Date(start + i * 86_400_000).toISOString());
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(40);
    expect(events(db)).toHaveLength(500);
    expect(events(db)[0].event_seq).toBe(41);
    const rollups = db.query<any, []>('SELECT * FROM file_search_observation_days').all();
    expect(rollups).toHaveLength(1); expect(rollups[0]).toMatchObject({ calls: 40, errors: 6, empty_pages: 12, location_pages: 8, cross_project_calls: 20 });
    expect(await retainFileSearchObservations(db, { file_search_observation_min_rows: 1 }, undefined, now)).toBe(499);
    const all = db.query<any, []>('SELECT SUM(calls) AS n,COUNT(DISTINCT regime_json) AS regimes FROM file_search_observation_days').get();
    expect(all).toEqual({ n: 539, regimes: 2 });
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(0); // raising the floor restores nothing
    expect(events(db)).toHaveLength(1);
    expect(db.query('SELECT * FROM search_observations').all()).toEqual(a2);
    expect(db.query('SELECT * FROM search_observation_meta').all()).toEqual(a2meta);
    const meta = db.query<any, []>('SELECT * FROM file_search_observation_meta').get();
    expect(meta.events).toBe(1); expect(meta.rows_removed).toBe(539);
    expect(meta.payload_bytes).toBe(events(db)[0].stored_payload_bytes);
  });

  test('recent-window rows survive even beyond the floor; rollup failure rolls back delete and accounting; abort does nothing', async () => {
    const { db } = fixture(); activeDays(db, 181, start);
    addCalls(db, 5, start); addCalls(db, 3, start + 180 * 86_400_000);
    db.exec("CREATE TRIGGER fail_rollup BEFORE INSERT ON file_search_observation_days BEGIN SELECT RAISE(ABORT,'forced'); END");
    const before = events(db), meta = db.query('SELECT * FROM file_search_observation_meta').all();
    expect(await retainFileSearchObservations(db, { file_search_observation_min_rows: 1 }, undefined, now)).toBe(0);
    expect(events(db)).toEqual(before); expect(db.query('SELECT * FROM file_search_observation_meta').all()).toEqual(meta);
    db.exec('DROP TRIGGER fail_rollup');
    expect(await retainFileSearchObservations(db, { file_search_observation_min_rows: 1 }, AbortSignal.abort(), now)).toBe(0);
    expect(await retainFileSearchObservations(db, { file_search_observation_min_rows: 1 }, undefined, now)).toBe(5);
    expect(events(db)).toHaveLength(3);
    expect(await retainFileSearchObservations(db, { file_search_observation_min_rows: 1 }, undefined, now)).toBe(0);
  });

  test('simple append timing on caller connection (diagnostic only; not a host-isolated latency gate)', () => {
    const dir = createIsolatedTestDir('cp113-append'); dirs.push(dir);
    const db = new Database(join(dir, 'sams.db')); open.push(db);
    applyConnectionPragmas(db);
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    seedProjectMeta(db, 'cp113-append');
    const record = { ownerProjectUuid: UUID, executorSessionId: null, executorMessageId: null, observedAgentId: null,
      startedAtMs: Date.now(), producedAtMs: Date.now(), payload: { surface: 'native', regime: {}, page: [], query: 'x'.repeat(2000) } };
    for (let i = 0; i < 20; i++) observations.appendFileSearchObservation(db, null, record);
    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t = performance.now(); expect(observations.appendFileSearchObservation(db, null, record)).toBe(true);
      samples.push(performance.now() - t);
    }
    samples.sort((a, b) => a - b);
    console.info('CP113 append timing (file-backed WAL/NORMAL, shared host)', JSON.stringify({ n: samples.length,
      mean_ms: samples.reduce((a, b) => a + b, 0) / samples.length, p50_ms: samples[100], p95_ms: samples[190] }));
  });

  test('multiple batches preserve the newest-row floor and exact rollup/meta counts', async () => {
    const { db } = fixture(); activeDays(db, 181, start); addCalls(db, 1705, start);
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(1205);
    expect(events(db)).toHaveLength(500);
    expect(db.query('SELECT SUM(calls) AS n FROM file_search_observation_days').get()).toEqual({ n: 1205 });
    expect(db.query<any, []>('SELECT events,rows_removed FROM file_search_observation_meta').get()).toEqual({ events: 500, rows_removed: 1205 });
  });

  test('active-day cutoff retains age 179 and permits age 180, independent of calendar gaps', async () => {
    const { db } = fixture(); activeDays(db, 180, start); addCalls(db, 501, start);
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(0);
    db.query('INSERT INTO sessions(id,started_at) VALUES(?,?)').run('last', new Date(now).toISOString());
    expect(await retainFileSearchObservations(db, undefined, undefined, now)).toBe(1);
    expect(events(db)).toHaveLength(500);
  });

  test('busy caller connection loses one append without waiting or changing the configured timeout', () => {
    const dir = createIsolatedTestDir('cp113-busy'); dirs.push(dir);
    const db = new Database(join(dir, 'sams.db')); open.push(db); applyConnectionPragmas(db);
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    seedProjectMeta(db, 'cp113-busy');
    const holder = new Database(db.filename); open.push(holder); holder.exec('BEGIN IMMEDIATE');
    const lost = observations.fileSearchObservationProcessCounters.lost, before = performance.now();
    try {
      expect(observations.appendFileSearchObservation(db, null, { ownerProjectUuid: UUID, executorSessionId: null,
        executorMessageId: null, observedAgentId: null, startedAtMs: now, producedAtMs: now, payload: {} })).toBe(false);
      expect(performance.now() - before).toBeLessThan(2000);
      expect(observations.fileSearchObservationProcessCounters.lost).toBe(lost + 1);
      expect(observations.fileSearchObservationProcessCounters.last_loss_code).toBe('SQLITE_BUSY');
      expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
      expect(events(db)).toHaveLength(0);
    } finally { holder.exec('ROLLBACK'); }
  });
});
