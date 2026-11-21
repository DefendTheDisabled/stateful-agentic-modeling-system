/**
 * CP-stm-094 E - repairs from the 2026-10-21 implementation audit
 * (`Artifacts_Agents/relay-files/2026-10-21T03-50_review_cp-stm-094-implementation.md`).
 *
 * - M-E1: expected tenure evidence that cannot be read admits nothing new. The batch catch-up and
 *   classification wait (cursor unchanged, nothing certified or withheld from ignorance) and resume
 *   once the evidence is readable; established certificates continue.
 * - M-E2: an interrupted classification pass never publishes its evidence digest as settled, so
 *   a retry with unchanged evidence still re-examines withheld rows - at the initial checkpoint,
 *   between classification pages, within re-examination and after a source read failure.
 * - M-E3: catalog changes advance the project's backup change detection in their transaction; a
 *   catalog-only change makes a non-forced backup due, and the copy carries it. No-ops do not.
 * - S-E1: a catalog with another definition (not STRICT, no CHECK) is incompatible, and refuses
 *   migration 16 before its cursor reset.
 * - S-E2: the gone-legacy operator does not report completion when a store became unreadable.
 * - M-E4 (re-audit): the native current-project `session_list` uses the running project's own
 *   ownership object, so a selected-but-unavailable federation withholds there exactly as in the
 *   indexer instead of falling into the deliberately-local rule.
 *
 * New product symbols are reached through namespace imports so the file loads on the audited
 * code too: its failures there are behavioural, not missing exports.
 *
 * Author: Partner-Opus 2026-10-21 (CP-stm-094 audit repairs).
 */

import { CP104_HISTORY_WRITE_ID_MIGRATION_VERSION } from '../../src/core/migrations.js';
import { VECTOR_PROVENANCE_MIGRATION_VERSION } from '../../src/core/schema.js';
import { FILE_LAYOUT_MIGRATION_VERSION } from '../../src/core/file-layout-schema.js';
import { FILE_SEARCH_OBSERVATION_MIGRATION_VERSION } from '../../src/core/file-search-observation-schema.js';
import { VECTOR_SWITCH_MIGRATION_VERSION } from '../../src/core/vector-switch-schema.js';
import { SERVED_MODEL_MIGRATION_VERSION } from '../../src/core/served-model-schema.js';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import {
  processSessionBatch,
  fetchSessionBatchPage,
  indexSessionPageSync,
  SESSION_EMBEDDING_CURSOR_KEY,
} from '../../src/session/session-embeddings.js';
import { createSessionIndexRunner, SESSION_INDEX_LAST_RUN_KEY, type SessionIndexRunSummary } from '../../src/session/session-index-run.js';
import { classifyIndexedSessionsSliced, evidenceDigest } from '../../src/session/session-classification.js';
import { readScopeProgress, SESSION_SCOPE_PROGRESS_KEY } from '../../src/session/session-directory.js';
import * as sessionDirectory from '../../src/session/session-directory.js';
import {
  bindSessionSource,
  catalogShape,
  certifySession,
  directoryKey,
  readCatalogRow,
  recordWithheldSession,
  retagSessionSource,
  SessionOwnership,
} from '../../src/session/session-directory.js';
import { ensureIndexTables, SESSION_INDEX_DIRECTORIES_MIGRATION_NAME, SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION } from '../../src/core/schema.js';
import { SESSION_INDEX_DIRECTORIES_DDL } from '../../src/session/session-directory.js';
import * as schemaModule from '../../src/core/schema.js';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { evaluateProjectBackupTriggers, getDefaultBackupConfig, performBackup } from '../../src/lifecycle/backup.js';
import { createOwnerToken } from '../../src/core/single-flight-registry.js';
import { createOpenCodeTools, type ToolRegistrationDeps } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import * as federationSelection from '../../src/plugin/federation-selection.js';
import { openDatabase } from '../../src/core/database.js';
import { shutdownPlugin } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import type { BusyBackoff, SliceController } from '../../src/session/background-slice.js';
import { runGoneLegacyCleanup } from '../../scripts/session-scope-legacy.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { upgradeForTests } from '../fixtures/migration-receipt.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_DIRS, TEST_SOURCE_KEY } from './session-test-helpers.js';

const at = (s: string): number => Date.parse(`${s.replace(' ', 'T')}Z`);
const MAIN = PROJECT_DIRS.MAIN;
const D = (name: string): string => (process.platform === 'win32' ? `C:\\cp094-audit\\${name}` : `/cp094-audit/${name}`);

function addSession(db: Database, id: string, directory: string, created: number): void {
  db.prepare('INSERT OR IGNORE INTO project (id, worktree) VALUES (?, ?)').run('proj_test', '/');
  db.prepare('INSERT INTO session (id, directory, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, NULL, ?, ?, ?)')
    .run(id, directory, 'proj_test', id, created, created);
}

function addText(db: Database, sessionId: string, id: string, time: number, text: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, time, time, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
}

/** A ledger where project `uuid` has held `path` since `created`, with optional recorded moves. */
function ledger(rows: Array<{ id: string; path: string; created: string }>, moves: Array<{ id: string; from: string; to: string; at: string }> = []): Database {
  const fed = new Database(':memory:');
  fed.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
            CREATE TABLE path_history (project_id TEXT, old_path TEXT, new_path TEXT, detected_at TEXT);`);
  for (const r of rows) fed.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(r.id, r.id, r.path, r.created);
  for (const m of moves) fed.prepare('INSERT INTO path_history VALUES (?, ?, ?, ?)').run(m.id, m.from, m.to, m.at);
  return fed;
}

const cursor = (samsDb: Database): string | null =>
  samsDb.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(SESSION_EMBEDDING_CURSOR_KEY)?.value ?? null;
const indexed = (samsDb: Database, id: string): number =>
  samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_message_embeddings WHERE session_id = ?').get(id)!.c;

// ─── M-E1 ──────────────────────────────────────────────────────

describe('audit M-E1: unreadable expected tenure evidence admits nothing and loses nothing', () => {
  let host: Database;
  let samsDb: Database;
  let good: Database;
  let broken: Database;
  let readable: boolean;
  let clock: number;
  let ownership: SessionOwnership;

  beforeEach(() => {
    host = createOpenCodeTestDb();
    bindSessionSource(host, process.platform === 'win32' ? 'C:\\test\\opencode\\opencode.db' : '/test/opencode/opencode.db');
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    good = ledger([{ id: 'U', path: MAIN, created: '2026-01-01 00:00:00' }]);
    broken = new Database(':memory:'); // a selected handle whose ledger cannot be read
    readable = false;
    clock = 0;
    ownership = new SessionOwnership({
      projectPath: MAIN, sourceKey: TEST_SOURCE_KEY, projectUuid: () => 'U',
      federation: () => (readable ? good : broken), tenureExpected: () => true, now: () => clock,
    } as ConstructorParameters<typeof SessionOwnership>[0]);
    addSession(host, 'ses_new', MAIN, at('2026-10-15 00:00:00'));
    addText(host, 'ses_new', 'm_new', 2_000, 'kookaburra outage line');
  });
  afterEach(() => {
    host.close(); good.close(); broken.close();
    cleanupDb(samsDb);
  });

  test('the batch waits (no cursor, no certificate) and resumes once the ledger is readable', async () => {
    const during = await processSessionBatch({ sessionDb: host, samsDb, ownership, embeddingProvider: null, batchSize: 50 });
    expect(during.processed).toBe(0);
    expect(cursor(samsDb)).toBeNull();
    expect(readCatalogRow(samsDb, 'ses_new')).toBeNull();
    expect(indexed(samsDb, 'ses_new')).toBe(0);
    readable = true;
    clock = 30_000; // the error read is retried after its interval
    const after = await processSessionBatch({ sessionDb: host, samsDb, ownership, embeddingProvider: null, batchSize: 50 });
    expect(after.processed).toBe(1);
    expect(readCatalogRow(samsDb, 'ses_new')).toEqual({ session_id: 'ses_new', directory_key: directoryKey(MAIN), source_key: TEST_SOURCE_KEY });
  });

  test('a page stops BEFORE an undecidable session: established own messages continue, the cursor stays before it', () => {
    addSession(host, 'ses_est', MAIN, at('2026-09-01 00:00:00'));
    addText(host, 'ses_est', 'm_est1', 1_000, 'established one');
    addText(host, 'ses_est', 'm_est2', 3_000, 'established two');
    certifySession(samsDb, 'ses_est', directoryKey(MAIN)!, TEST_SOURCE_KEY);
    readable = true;
    const page = fetchSessionBatchPage({ sessionDb: host, samsDb, ownership, limit: 50 });
    expect(page.candidates.map(c => c.message_id)).toEqual(['m_est1', 'm_new', 'm_est2']);
    readable = false;
    ownership.refresh(); // the evidence becomes unreadable between the fetch and the slice
    const slice = indexSessionPageSync({ sessionDb: host, samsDb, embeddingProvider: null, ownership, page });
    expect(slice.consumed).toBe(1);
    expect((slice as { evidenceUnavailable?: boolean }).evidenceUnavailable).toBe(true);
    expect(indexed(samsDb, 'ses_est')).toBe(1);
    expect(readCatalogRow(samsDb, 'ses_new')).toBeNull();
    expect(cursor(samsDb)).toBe('1000');
    // Recovery: the same history continues from the stopped candidate.
    readable = true;
    ownership.refresh();
    const next = fetchSessionBatchPage({ sessionDb: host, samsDb, ownership, limit: 50 });
    expect(next.candidates.map(c => c.message_id)).toEqual(['m_new', 'm_est2']);
    const resumed = indexSessionPageSync({ sessionDb: host, samsDb, embeddingProvider: null, ownership, page: next });
    expect(resumed.consumed).toBe(2);
    expect(indexed(samsDb, 'ses_new')).toBe(1);
    expect(indexed(samsDb, 'ses_est')).toBe(2);
  });

  test('the background run reports the deferral (not complete) and classifies nothing from ignorance', async () => {
    samsDb.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
                 VALUES ('ses_new', 0, 0, 'user', 'legacy', 'skipped')`);
    const runner = createSessionIndexRunner({
      samsDb, sessionDb: host, dbPath: `C:\\cp094-audit\\${crypto.randomUUID()}\\.state\\sams.db`, ownership,
      vecAvailable: false, embeddingProvider: null, owner: createOwnerToken('m-e1'), signal: new AbortController().signal,
    });
    expect(runner.start('startup')).toBe('background_started');
    await runner.whenIdle();
    const summary = JSON.parse(samsDb.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?')
      .get(SESSION_INDEX_LAST_RUN_KEY)!.value) as SessionIndexRunSummary;
    expect(summary.outcome).toBe('error');
    expect(summary.error).toContain('tenure evidence unavailable');
    expect(summary.batch.consumed).toBe(0);
    expect(cursor(samsDb)).toBeNull();
    expect(readScopeProgress(samsDb)?.state).toBe('evidence_unavailable');
    expect(readCatalogRow(samsDb, 'ses_new')).toBeNull(); // neither certified nor withheld
  });
});

// ─── M-E2 ──────────────────────────────────────────────────────

describe('audit M-E2: an interrupted pass never settles its evidence digest', () => {
  const P = D('P');
  const Q = D('Q');
  const STORE = directoryKey(D('store.db'))!;
  // Minimal stand-ins: classification calls only these members.
  const noYield = { maybeYield: async () => {}, yield: async () => {}, shouldYield: () => false } as unknown as SliceController;
  const backoff = { succeeded: () => {}, wait: async () => false } as unknown as BusyBackoff;

  /**
   * The auditor's case, extended: withheld historical rows that become provably own once X's
   * missing move record P -> Q is added, plus unclassified indexed sessions.
   */
  function fixture(options: { withheld: number; unclassified: number }) {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT, modified_at TEXT);
             CREATE TABLE session_message_embeddings (id INTEGER PRIMARY KEY, session_id TEXT);`);
    db.exec(SESSION_INDEX_DIRECTORIES_DDL);
    const host = new Database(':memory:');
    host.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER)');
    const withheld: string[] = [];
    for (let i = 0; i < options.withheld; i++) {
      const id = `withheld-${i}`;
      withheld.push(id);
      db.prepare('INSERT INTO session_message_embeddings (session_id) VALUES (?)').run(id);
      recordWithheldSession(db, id, STORE);
      host.prepare('INSERT INTO session VALUES (?, ?, ?)').run(id, P, at('2026-10-05 00:00:00'));
    }
    for (let i = 0; i < options.unclassified; i++) {
      const id = `fresh-${i}`;
      db.prepare('INSERT INTO session_message_embeddings (session_id) VALUES (?)').run(id);
      host.prepare('INSERT INTO session VALUES (?, ?, ?)').run(id, Q, at('2026-10-15 00:00:00'));
    }
    const fed = ledger([{ id: 'X', path: Q, created: '2026-10-01 00:00:00' }]);
    const own = new SessionOwnership({ projectPath: Q, sourceKey: STORE, projectUuid: () => 'X', federation: () => fed });
    const oldDigest = evidenceDigest(own);
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(SESSION_SCOPE_PROGRESS_KEY,
      JSON.stringify({ state: 'complete', pending_sessions: 0, evidence_digest: oldDigest }));
    fed.prepare('INSERT INTO path_history VALUES (?, ?, ?, ?)').run('X', P, Q, '2026-10-10 00:00:00');
    own.refresh();
    return { db, host, fed, own, withheld, oldDigest };
  }

  /** A slicer that throws at the n-th call of `method` (1-based). */
  function interruptAt(method: 'maybeYield' | 'yield', n: number) {
    let calls = 0;
    const fail = async () => { if (++calls === n) throw new Error(`simulated disposal at ${method} #${n}`); };
    return { ...noYield, [method]: fail } as unknown as SliceController;
  }

  const cases: Array<[string, { withheld: number; unclassified: number }, (f: ReturnType<typeof fixture>) => Promise<void>]> = [
    ['at the initial checkpoint (the audit case)', { withheld: 1, unclassified: 1 }, async f => {
      await expect(classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: interruptAt('maybeYield', 1), backoff })).rejects.toThrow();
    }],
    ['between classification pages', { withheld: 1, unclassified: 3 }, async f => {
      await expect(classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: interruptAt('yield', 1), backoff, pageSize: 1 })).rejects.toThrow();
    }],
    ['within re-examination', { withheld: 3, unclassified: 1 }, async f => {
      // Pass 1 has one page (yield #1); re-examination's first page is yield #2.
      await expect(classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: interruptAt('yield', 2), backoff, pageSize: 1 })).rejects.toThrow();
    }],
    ['after a source read failure', { withheld: 1, unclassified: 1 }, async f => {
      const failing = new Database(':memory:'); // no session table: the read fails
      try {
        const r = await classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: failing, ownership: f.own, slicer: noYield, backoff });
        expect(r.progress?.state).toBe('source_unreadable');
      } finally { failing.close(); }
    }],
  ];

  test.each(cases)('%s, an ordinary retry with unchanged evidence still re-examines and certifies', async (_name, shape, interrupt) => {
    const f = fixture(shape);
    try {
      await interrupt(f);
      const checkpoint = readScopeProgress(f.db)!;
      expect(checkpoint.state).not.toBe('complete');
      expect(checkpoint.evidence_digest).toBe(f.oldDigest); // not settled by the interrupted pass
      const retry = await classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: noYield, backoff });
      expect(retry.reexamined).toBeGreaterThan(0);
      for (const id of f.withheld) {
        expect(readCatalogRow(f.db, id)).toEqual({ session_id: id, directory_key: directoryKey(P), source_key: STORE });
      }
      const settled = readScopeProgress(f.db)!;
      expect(settled.state).toBe('complete');
      expect(settled.evidence_digest).toBe(evidenceDigest(f.own));
      expect(settled.attempt_digest).toBeUndefined();
    } finally {
      f.db.close(); f.host.close(); f.fed.close();
    }
  });

  test('CONTROL: uninterrupted, the pass re-examines once; a second run with the same evidence does not', async () => {
    const f = fixture({ withheld: 1, unclassified: 1 });
    try {
      const first = await classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: noYield, backoff });
      expect(first.reexamined).toBe(1);
      const second = await classifyIndexedSessionsSliced({ samsDb: f.db, sessionDb: f.host, ownership: f.own, slicer: noYield, backoff });
      expect(second.reexamined).toBe(0);
    } finally {
      f.db.close(); f.host.close(); f.fed.close();
    }
  });
});

// ─── M-E3 ──────────────────────────────────────────────────────

describe('audit M-E3: catalog changes advance backup change detection', () => {
  const counter = (db: Database) => Number(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get()?.value);
  const put = (db: Database, key: string, value: string) =>
    db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(key, value);
  const seedCounters = (db: Database) => {
    put(db, 'last_backup_at', '2026-10-01T00:00:00Z');
    put(db, 'last_backup_session_index', '1');
    put(db, 'backup_change_counter', '7');
    put(db, 'last_backup_change_counter', '7');
  };
  const decide = (db: Database) => evaluateProjectBackupTriggers(db, 2, 5, getDefaultBackupConfig(), Date.parse('2026-10-21T00:00:00Z'));
  const KEY = directoryKey(MAIN)!;

  test('a catalog-only change makes the modulo/ceiling backup due; identical rewrites stay no-ops', () => {
    const db = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      seedCounters(db);
      expect(decide(db)).toMatchObject({ due: false, reason: 'no_changes' });
      certifySession(db, 'new-own', KEY, TEST_SOURCE_KEY);
      expect(counter(db)).toBe(8);
      expect(decide(db)).toMatchObject({ due: true });
      // No-op controls: the same certificate, the same source, an own row "withheld".
      certifySession(db, 'new-own', KEY, TEST_SOURCE_KEY);
      retagSessionSource(db, 'new-own', TEST_SOURCE_KEY);
      recordWithheldSession(db, 'new-own', TEST_SOURCE_KEY);
      expect(counter(db)).toBe(8);
      // Each real kind of change advances it: retag, withheld record, record deletion.
      retagSessionSource(db, 'new-own', directoryKey(D('other.db'))!);
      recordWithheldSession(db, 'foreign', TEST_SOURCE_KEY);
      (sessionDirectory as unknown as { deleteCatalogRow: (d: Database, id: string) => number }).deleteCatalogRow(db, 'foreign');
      expect(counter(db)).toBe(11);
    } finally { db.close(); }
  });

  test('a non-forced backup runs for a catalog-only change and its copy carries the new record; no change, no backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp094-me3-'));
    const db = new Database(join(dir, 'sams.db'));
    try {
      db.exec('PRAGMA journal_mode = WAL');
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      const vec = (() => { try { return loadExtensions(db).vecLoaded; } catch { return false; } })();
      seedCounters(db);
      const config = { ...getDefaultBackupConfig(), enabled: true };
      expect(await performBackup(db, 30, config, dir, vec, false)).toBeNull(); // CONTROL: nothing changed
      certifySession(db, 'ses_admitted', KEY, TEST_SOURCE_KEY);
      const result = await performBackup(db, 31, config, dir, vec, false);
      expect(result).not.toBeNull();
      const copyPath = join(dir, 'restored.db');
      writeFileSync(copyPath, zlib.brotliDecompressSync(readFileSync(result!.path)));
      const copy = new Database(copyPath, { readonly: true });
      try {
        expect(copy.query('SELECT session_id, directory_key, source_key FROM session_index_directories').all())
          .toEqual([{ session_id: 'ses_admitted', directory_key: KEY, source_key: TEST_SOURCE_KEY }]);
      } finally { copy.close(); }
    } finally {
      db.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* supervisor cleanup */ }
    }
  });
});

// ─── S-E1 ──────────────────────────────────────────────────────

describe('audit S-E1: only the declared catalog definition is present', () => {
  test.each([
    ['not STRICT, no CHECK', 'CREATE TABLE session_index_directories (session_id TEXT PRIMARY KEY, directory_key TEXT, source_key TEXT)'],
    ['STRICT without the CHECK', 'CREATE TABLE session_index_directories (session_id TEXT PRIMARY KEY, directory_key TEXT, source_key TEXT) STRICT'],
  ])('%s is incompatible; migration 16 refuses before its reset', (_name, ddl) => {
    const shaped = new Database(':memory:');
    try {
      shaped.exec(ddl);
      expect(catalogShape(shaped)).toBe('incompatible');
    } finally { shaped.close(); }
    const db = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      db.exec('DROP TABLE session_index_directories');
      db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION); // CP-stm-104: a pre-16 database also lacks 17
      db.exec(ddl);
      db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, '42')").run(SESSION_EMBEDDING_CURSOR_KEY);
      expect(runMigrations(db).success).toBe(false);
      expect(db.query('SELECT 1 FROM schema_migrations WHERE version = ?').get(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION)).toBeNull();
      expect(cursor(db)).toBe('42'); // no cursor reset
    } finally { db.close(); }
  });

  test('CONTROL: the declared definition is present, and a fresh database has it', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SESSION_INDEX_DIRECTORIES_DDL);
      expect(catalogShape(db)).toBe('present');
    } finally { db.close(); }
    const fresh = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(fresh).migrationResult.success).toBe(true);
      expect(catalogShape(fresh)).toBe('present');
    } finally { fresh.close(); }
  });
});

// ─── M-E4 (re-audit) ───────────────────────────────────────────

describe('audit M-E4: current-project session_list takes the indexer\'s tenure decision', () => {
  // X held P from Oct 1, moved P -> Q on Oct 10; Y first claimed P on Oct 12. Host sessions at P:
  // oldX (Oct 5, X's proved history) and newY (Oct 15, already certified for Y).
  const P = D('P');
  const Q = D('Q');
  const SOURCE = process.platform === 'win32' ? 'C:\\cp094-audit\\list\\opencode.db' : '/cp094-audit/list/opencode.db';
  const tenureRule = (runtime: { current: { state: string } }) => {
    const rule = (federationSelection as Record<string, unknown>).federationTenureExpected as ((r: unknown) => boolean) | undefined;
    // The plugin's rule (index.ts): selected or unavailable federation expects recorded tenure.
    return rule ? rule(runtime) : runtime.current.state === 'selected' || runtime.current.state === 'unavailable';
  };

  function harness(condition: 'readable' | 'unavailable' | 'disabled') {
    const host = createOpenCodeTestDb();
    bindSessionSource(host, SOURCE);
    addSession(host, 'oldX', P, at('2026-10-05 00:00:00'));
    addSession(host, 'newY', P, at('2026-10-15 00:00:00'));
    addText(host, 'oldX', 'm_oldX', 1_000, 'old x');
    addText(host, 'newY', 'm_newY', 2_000, 'new y');
    const samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    samsDb.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'Y'), ('project_name', 'y-project')").run();
    certifySession(samsDb, 'newY', directoryKey(P)!, directoryKey(SOURCE)!);
    const fed = condition === 'readable'
      ? ledger([{ id: 'X', path: Q, created: '2026-10-01 00:00:00' }, { id: 'Y', path: P, created: '2026-10-12 00:00:00' }],
        [{ id: 'X', from: P, to: Q, at: '2026-10-10 00:00:00' }])
      : null;
    const runtime = { current: { state: condition === 'readable' ? 'selected' : condition } };
    // The running project's ownership object, built as the plugin builds the indexer's.
    const sessionOwnership = new SessionOwnership({
      projectPath: P, sourceKey: directoryKey(SOURCE), projectUuid: () => 'Y',
      federation: () => fed, tenureExpected: () => tenureRule(runtime),
    } as ConstructorParameters<typeof SessionOwnership>[0]);
    const tools = createOpenCodeTools({
      db: samsDb, readDb: samsDb, embeddingProvider: null, sessionManager: new SessionManager(),
      federationDb: fed, projectPath: P, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS,
      federation: runtime as never, sessionOwnership,
    } as ToolRegistrationDeps);
    const list = async (): Promise<string[]> => {
      const out = JSON.parse(await (tools.session_list as unknown as { execute: (a: unknown, c: unknown) => Promise<string> })
        .execute({}, { sessionID: 'ses_caller' }));
      const rows = (Array.isArray(out) ? out : out.sessions ?? out.results ?? []) as Array<{ session_id: string }>;
      if (!Array.isArray(rows)) throw new Error(`unexpected session_list output: ${JSON.stringify(out)}`);
      return rows.map(r => r.session_id).sort();
    };
    const close = () => { host.close(); fed?.close(); cleanupDb(samsDb); };
    return { list, close };
  }

  test.each([
    ['readable selected ledger: X\'s proved history is not Y\'s', 'readable', ['newY']],
    ['selected but unavailable (no handle): only certified history, never the local rule', 'unavailable', ['newY']],
    ['CONTROL deliberately disabled (no handle): the approved current-directory rule', 'disabled', ['newY', 'oldX']],
  ] as const)('%s', async (_name, condition, expected) => {
    const h = harness(condition);
    try {
      expect(await h.list()).toEqual([...expected]);
    } finally { h.close(); }
  });
});

// ─── Slot 16 bound to its name (CP-093 C1 collision, ISC 4431) ─────

describe('migration 16 counts as E only under its own name', () => {
  const FOREIGN = 'cp093_c1_embedding_profiles'; // C1's former slot-16 claim, a stand-in name
  const schemaMod = schemaModule as Record<string, unknown>;
  const stampOf = (db: Database): string =>
    (schemaMod.sessionScopeMigrationStamp as ((d: Database) => string) | undefined)?.(db) ?? 'no-helper';
  const hasCatalog = (db: Database) =>
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index_directories'").get() !== null;

  /** A current database, then: E's catalog and stamp removed, and slot 16 restamped `name`. */
  function stampedSixteen(name: string | null): Database {
    const db = new Database(':memory:');
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    db.exec('DROP TABLE session_index_directories');
    db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION); // CP-stm-104: a pre-16 database also lacks 17
    if (name) db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION, name);
    db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, '42')").run(SESSION_EMBEDDING_CURSOR_KEY);
    return db;
  }

  test('a database stamped 16 by another migration is not E-complete: no catalog re-creation, the run is refused', () => {
    const db = stampedSixteen(FOREIGN);
    try {
      // B1 (before migrations) must not read the foreign stamp as "E ran, catalog lost".
      const b1 = ensureIndexTables(db, { vecLoaded: false });
      expect(b1.created).not.toContain('session_index_directories');
      expect(hasCatalog(db)).toBe(false);
      // The runner never reaches slot 16 by version (max is already 16); it must still refuse it.
      const run = runMigrations(db);
      expect(run.success).toBe(false);
      expect(run.error).toContain('MIGRATION_SLOT_CONFLICT');
      expect(run.error).toContain(FOREIGN);
      expect(db.query('SELECT name FROM schema_migrations WHERE version = ?').get(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION))
        .toEqual({ name: FOREIGN }); // stamp untouched
      expect(cursor(db)).toBe('42'); // E's cursor reset did not run
      expect(catalogShape(db)).toBe('missing'); // search/list/status: an error, never unscoped
    } finally { db.close(); }
  });

  test('the stamp is read by version AND name: applied, foreign, absent', () => {
    for (const [name, expected] of [[SESSION_INDEX_DIRECTORIES_MIGRATION_NAME, 'applied'], [FOREIGN, 'foreign'], [null, 'absent']] as const) {
      const db = stampedSixteen(name);
      try { expect(stampOf(db)).toBe(expected); } finally { db.close(); }
    }
  });

  test('CONTROLS: E\'s own stamp with the catalog lost is restored by B1; no stamp is migrated normally', () => {
    const own = stampedSixteen(SESSION_INDEX_DIRECTORIES_MIGRATION_NAME);
    try {
      expect(ensureIndexTables(own, { vecLoaded: false }).created).toContain('session_index_directories');
      expect(catalogShape(own)).toBe('present');
      expect(runMigrations(own).success).toBe(true);
      expect(cursor(own)).toBe('42'); // already applied: no second reset
    } finally { own.close(); }
    const none = stampedSixteen(null);
    try {
      expect(ensureIndexTables(none, { vecLoaded: false }).created).not.toContain('session_index_directories');
      const run = runMigrations(none);
      expect(run.success).toBe(true);
      // CP-stm-106 appends 18 (cp106_vector_provenance) behind CP-104's 17, and CP-stm-111 19 (cp111_file_layout_scope)
      // behind it, then CP-stm-113 20 and CP-stm-108 21; a pre-16 database applies all six.
      expect(run.applied).toEqual([SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION,
        VECTOR_PROVENANCE_MIGRATION_VERSION, FILE_LAYOUT_MIGRATION_VERSION, FILE_SEARCH_OBSERVATION_MIGRATION_VERSION,
        VECTOR_SWITCH_MIGRATION_VERSION, SERVED_MODEL_MIGRATION_VERSION, 23]); // CP-stm-126: and 22; CP-stm-128: and 23
      expect(catalogShape(none)).toBe('present');
      expect(cursor(none)).toBeNull(); // the one reset for the changed domain
    } finally { none.close(); }
  });
});

// ─── M-E5 / S-E3 (confirmation 2): the refusal comes before B1's destructive work ─────

describe('audit M-E5: a foreign stamp at 16 is refused before B1 drops, deletes or resets anything', () => {
  const FOREIGN = 'cp093_c1_embedding_profiles';
  const metaOf = (db: Database, key: string) =>
    db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
  const tableSet = (db: Database) =>
    new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));

  /**
   * The auditor's paired fixture, on disk at the plugin's path: a current database whose keyword
   * index table is missing (as after a restore) while one cached text row and cursor 42 survive;
   * slot 16 stamped `stamp` (or, `null`, an older database: no stamp 16 and no catalog).
   */
  function projectWithSlot(stamp: string | null): { projectPath: string; dbPath: string } {
    const projectPath = join(getCurrentIsolationLayout().workspace, `cp094-me5-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(join(projectPath, '.state'), { recursive: true });
    const dbPath = join(projectPath, '.state', 'sams.db');
    const db = openDatabase(dbPath);
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      db.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
               VALUES ('ses_cached', 0, 0, 'user', 'h', 'skipped')`);
      db.exec('DROP TABLE session_content_fts');
      db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, '42')").run(SESSION_EMBEDDING_CURSOR_KEY);
      db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION); // CP-stm-104: a pre-16 database also lacks 17
      if (stamp) db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION, stamp);
      else db.exec('DROP TABLE session_index_directories');
    } finally { db.close(); }
    return { projectPath, dbPath };
  }
  const start = (projectPath: string) => initializeTestPlugin({ projectPath, embeddingProvider: new MockEmbeddingProvider() });

  test('through the real startup order, the database another build migrated is left exactly as it was', () => {
    const { projectPath, dbPath } = projectWithSlot(FOREIGN);
    let error: unknown;
    try { shutdownPlugin(start(projectPath)); } catch (e) { error = e; }
    expect(String(error)).toContain('MIGRATION_SLOT_CONFLICT');
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.query('SELECT COUNT(*) AS c FROM session_message_embeddings').get()).toEqual({ c: 1 }); // cached row kept
      expect(metaOf(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('42'); // no cursor reset
      expect(tableSet(db).has('session_content_fts')).toBe(false); // nothing re-created either
      expect(db.query('SELECT name FROM schema_migrations WHERE version = ?').get(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION))
        .toEqual({ name: FOREIGN });
    } finally { db.close(); }
  });

  test('S-E3: the refusal names the owner and safe recovery, never editing the stamp', () => {
    const { projectPath } = projectWithSlot(FOREIGN);
    let message = '';
    try { shutdownPlugin(start(projectPath)); } catch (e) { message = String(e); }
    expect(message).toContain(`stamped '${FOREIGN}'`);
    expect(message).toContain("'cp093_...' is CP-stm-093");
    expect(message).toContain('open this project with that build');
    expect(message).toContain('restore its database from a backup taken before that build first opened it');
    expect(message).toContain('Do not rename or delete schema_migrations rows');
    expect(message).toContain("stop and ask the project's lead");
    expect(message).toContain('Nothing was changed');
  });

  test('B1 itself refuses, and rechecks under its write lock', () => {
    const { dbPath } = projectWithSlot(FOREIGN);
    const db = new Database(dbPath);
    try {
      // The stamp appears only after B1's first look: the under-lock recheck still refuses.
      db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION); // CP-stm-104: a pre-16 database also lacks 17
      const late = ensureIndexTables(db, {
        vecLoaded: false,
        beforeLock: () => {
          const other = new Database(dbPath);
          try { other.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION, FOREIGN); }
          finally { other.close(); }
        },
      });
      expect(late.outcome as string).toBe('refused');
      expect(db.query('SELECT COUNT(*) AS c FROM session_message_embeddings').get()).toEqual({ c: 1 });
      expect(metaOf(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('42');
      expect(ensureIndexTables(db, { vecLoaded: false }).outcome as string).toBe('refused'); // first-look refusal
    } finally { db.close(); }
  });

  test('CONTROLS: E\'s own stamp and an older database without 16 start normally, B1 rebuilding first', async () => {
    for (const stamp of [SESSION_INDEX_DIRECTORIES_MIGRATION_NAME, null]) {
      const { projectPath, dbPath } = projectWithSlot(stamp);
      // Release item D (round 5): the host's backup-and-upgrade sequence runs B1 and the migrations, in this order.
      await upgradeForTests(dbPath);
      shutdownPlugin(start(projectPath));
      const db = new Database(dbPath, { readonly: true });
      try {
        expect(tableSet(db).has('session_content_fts')).toBe(true); // B1 rebuilt the incomplete index
        expect(tableSet(db).has('session_index_directories')).toBe(true);
        expect(db.query('SELECT name FROM schema_migrations WHERE version = ?').get(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION))
          .toEqual({ name: SESSION_INDEX_DIRECTORIES_MIGRATION_NAME });
      } finally { db.close(); }
    }
  });
});

// ─── S-E2 ──────────────────────────────────────────────────────

describe('audit S-E2: a store unreadable after applying is not a completion', () => {
  test('the re-plan after apply sees an unreadable store: incomplete, not complete', async () => {
    const db = new Database(':memory:');
    const store = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      const vec = (() => { try { return loadExtensions(db).vecLoaded; } catch { return false; } })();
      db.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
               VALUES ('ses_gone', 0, 0, 'user', 'h', 'pending')`);
      store.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
      // The store answers the plan and the apply, then becomes unreadable for the verification re-plan.
      let probes = 0;
      const flaky = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (sql: string) => {
              if (/SELECT 1 FROM session LIMIT 1/.test(sql) && ++probes >= 2) throw new Error('disk I/O error');
              return target.query(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Database;
      const report = await runGoneLegacyCleanup(db, [{ sourceKey: TEST_SOURCE_KEY, db: flaky, file: 'flaky.db' }], { apply: true, vecLoaded: vec });
      if (!vec) {
        expect(report.outcome).toBe('refused'); // no sqlite-vec: apply refuses before any deletion
        return;
      }
      expect(report.applied?.deletedSessions).toBe(1);
      expect(report.outcome).toBe('incomplete');
      expect(report.unreadable.length).toBe(1);
    } finally { store.close(); db.close(); }
  });
});
