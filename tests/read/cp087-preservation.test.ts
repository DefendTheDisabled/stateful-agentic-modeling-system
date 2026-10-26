/**
 * CP-stm-087 gates (b)/(c) cross-project and surface items through the real tool wrapper:
 *  - unknown request keys (including every private tuning name) change nothing: same output, same family/path;
 *  - a remote project still on the pre-CP-087 schema is read through a read-only lease: never migrated or written,
 *    searched with exact uncached coverage, observed only at the caller's home;
 *  - embedding census: one effective query embedding per logical request across targets; none for exact-ID or metadata.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:20-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { uninstallSearchCoverage } from '../../src/core/search-coverage-schema.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors, storedMeaningCorpus } from '../fixtures/cp106-vectors.js';
import { writeEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const HOME = 'c0870000-0000-4000-8000-0000000000b1';
const REMOTE = 'c0870000-0000-4000-8000-0000000000b2';
const WRITER: SessionContext = {
  session_id: 'ses_cp087_pres', project_path: 'cp087-pres', session_index: 7, session_injected: true,
  agent_name: 'cp087-pres', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-16T18:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ro */ } try { db.close(); } catch { /* closed */ } }
  Bun.sleepSync(30);
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

async function project(uuid: string, name: string, provider: MockEmbeddingProvider, contents: string[]) {
  const dir = createIsolatedTestDir(`cp087-pres-${name}`);
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const vec = loadExtensions(db).vecLoaded;
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  if (vec) applyVecSchema(db);
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of [['project_id', name], ['project_uuid', uuid], ['project_name', name], ['entry_sequence', '0'], ['session_counter', '25'], ['backup_change_counter', '0']]) stmt.run(k, v);
  const ids: string[] = [];
  for (const content of contents) ids.push((await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', content } as WriteInput, provider, WRITER)).entry_id);
  // CP-stm-106 G1 review S1: the writer-backed corpus is stored meaning, not only a query census: one physical vector
  // with produced provenance per written entry.
  if (vec) expect(storedMeaningCorpus(db)).toEqual({ vectors: contents.length, provenance: contents.length });
  return { dir, db, ids, vec };
}
/** Make a project look exactly like a pre-CP-087 (v13) database: no observation/coverage objects, no 14/15 stamps. */
function toPreCp087(db: Database): void {
  db.exec('BEGIN');
  uninstallSearchCoverage(db);
  db.exec('DROP TABLE search_cov_state; DROP VIEW search_fetch_routes; DROP TABLE search_observations; DROP TABLE search_observation_meta');
  db.exec('DELETE FROM schema_migrations WHERE version >= 14');
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}
const fileFacts = (path: string) => ({ size: statSync(path).size, mtime: statSync(path).mtimeMs, sha: createHash('sha256').update(readFileSync(path)).digest('hex') });

async function world() {
  const provider = new MockEmbeddingProvider();
  const home = await project(HOME, 'cp087-home', provider, ['ledger settlement procedure alpha', 'ledger closing beta', 'unrelated gamma']);
  const remote = await project(REMOTE, 'cp087-remote', provider, ['ledger remote delta', 'remote epsilon note']);
  toPreCp087(remote.db);
  const remotePath = join(remote.dir, '.state', 'sams.db');
  remote.db.close();
  const fedDir = createIsolatedTestDir('cp087-pres-fed');
  dirs.push(fedDir);
  const fed = openFederation(fedDir);
  open.push(fed);
  registerProject(fed, HOME, home.dir, 'cp087-home');
  registerProject(fed, REMOTE, remote.dir, 'cp087-remote');
  provider.embedQueryCalls = [];
  const tools = createOpenCodeTools({ db: home.db, readDb: home.db, embeddingProvider: provider, sessionManager: new SessionManager(), federationDb: fed,
    projectPath: home.dir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, vecAvailable: home.vec } as never);
  const ctx = (messageID: string) => ({ sessionID: 'ses_root', messageID, agent: 'partner-opus', directory: home.dir, worktree: home.dir,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {} });
  return { provider, home, remote, remotePath, fed, tools, ctx };
}
const strip = (text: string) => { const o = JSON.parse(text); for (const r of o.results ?? []) delete r.staleness_days; return o; };
const lastPayload = (db: Database) => JSON.parse(db.query<{ payload_json: string }, []>('SELECT payload_json FROM search_observations ORDER BY event_seq DESC LIMIT 1').get()!.payload_json);

describe('CP-087 preservation and embedding census through the native tool', () => {
  test('unknown keys, including every private tuning name, are refused before execution: no event, no access credit, no write', async () => {
    const { tools, ctx, home } = await world();
    await tools.sams_search.execute({ query: 'ledger' } as never, ctx('m1') as never);
    const facts = () => home.db.query<{ events: number; access: number; counter: string }, []>(`SELECT (SELECT COUNT(*) FROM search_observations) AS events,
      (SELECT SUM(access_count) FROM state_entries) AS access, (SELECT value FROM project_meta WHERE key = 'backup_change_counter') AS counter`).get()!;
    const before = facts();
    const noisy = JSON.parse(await tools.sams_search.execute({ query: 'ledger', family: 'l1', forceCoverageUncached: true, tuning: { family: 'r0f' },
      asOf: '2020-01-01T00:00:00Z', kFts: 1, importanceCredit: true, gathering: 'lists', bogus: 1 } as never, ctx('m2') as never));
    expect(noisy.code).toBe('UNKNOWN_PARAMETER');
    for (const key of ['family', 'forceCoverageUncached', 'tuning', 'asOf', 'kFts', 'importanceCredit', 'gathering']) expect(noisy.error).toContain(key);
    expect(facts()).toEqual(before);
  });

  test('a pre-CP-087 remote is searched exactly (uncached), never migrated or written; the event is recorded at home only', async () => {
    const { tools, ctx, home, remotePath } = await world();
    const before = fileFacts(remotePath);
    const out = JSON.parse(await tools.sams_search.execute({ query: 'ledger', cross_project: true } as never, ctx('m1') as never));
    expect(out.results.some((r: { entry_id: string }) => r.entry_id.startsWith(REMOTE))).toBe(true);
    expect(out.results.some((r: { entry_id: string }) => r.entry_id.startsWith(HOME))).toBe(true);
    const targets = lastPayload(home.db).targets as Array<Record<string, unknown>>;
    expect(targets.find(t => t.project_id === REMOTE)).toMatchObject({ family: 'b2c', path: 'uncached', coverage_store: 'absent', fallback: null, pending_rows: null });
    expect(targets.find(t => t.project_id === 'cp087-home')).toMatchObject({ family: 'b2c', path: 'indexed', coverage_store: 'usable' });
    expect(fileFacts(remotePath)).toEqual(before);
    const remote = new Database(remotePath, { readonly: true });
    expect(remote.query<{ v: number }, []>('SELECT MAX(version) AS v FROM schema_migrations').get()!.v).toBe(13);
    expect(remote.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'search_%'").get()!.n).toBe(0);
    remote.close();
  });

  test('embedding census: one query embedding per logical cross-project request; none for an exact ID or a metadata search', async () => {
    const { tools, ctx, provider, home } = await world();
    expect(home.vec).toBe(true); // the semantic arm must really run, or this census would pass vacuously
    provider.embedQueryCalls = [];
    await tools.sams_search.execute({ query: 'ledger settlement', cross_project: true } as never, ctx('m1') as never);
    expect(provider.embedQueryCalls).toEqual(['ledger settlement']);
    provider.embedQueryCalls = [];
    await tools.sams_search.execute({ query: home.ids[0] } as never, ctx('m2') as never);
    await tools.sams_search.execute({ type: 'observation', cross_project: true } as never, ctx('m3') as never);
    expect(provider.embedQueryCalls).toEqual([]);
    // Discriminating control: a second logical request is a second embedding.
    await tools.sams_search.execute({ query: 'ledger settlement' } as never, ctx('m4') as never);
    expect(provider.embedQueryCalls.length).toBe(1);
  });
});
