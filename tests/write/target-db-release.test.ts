/**
 * s5 write-path (b): a cross-project write releases its target project's file when it returns.
 *
 * Before: openTargetDb cached the target connection for the life of the process, and closeCachedTargetDbs() closed a
 * plain Database that had run more than 20 distinct query texts and left the INSERT at write/pipeline.ts unfinalized,
 * so on Windows the file stayed open (rename EBUSY) until garbage collection (evidence/cp125/handle-sites). After: each
 * call holds the target through acquireTargetDb, the last holder's release closes it, and the connection is a
 * FinalizingDatabase.
 *
 * The rename checks are the Windows handle property (a POSIX rename succeeds on an open file), so they run on Windows;
 * no check forces a garbage collection. The target is built at a separate path and copied in, so no fixture connection
 * ever opens the target file (CP-stm-125's fixture lesson). The concurrency and finalization checks run everywhere.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions, openDatabase } from '../../src/core/database.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import {
  closeCachedTargetDbs, createCrossProjectNotification, openFederation, registerProject,
} from '../../src/core/federation.js';
import * as federation from '../../src/core/federation.js';
import type { EmbeddingProvider, SessionContext } from '../../src/types.js';
import { cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { GPU_ATTR } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

const WINDOWS = process.platform === 'win32';
const SOURCE = '11111111-1111-4111-8111-1111111111a1', TARGET = '22222222-2222-4222-8222-2222222222b2';

/** Scalar provider with deterministic vectors; `delay(text)` ms before each document vector returns (a macrotask). */
function provider(delay: (text: string) => number = () => 0): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  return {
    dimensions: 768, modelId: EMBEDDING_MODEL_ID,
    embedDocument: text => mock.embedDocument(text), embedQuery: text => mock.embedQuery(text),
    embedDocumentAttributed: async text => {
      const ms = delay(text);
      if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
      return { vector: await mock.embedDocument(text), binding: 'webgpu/fp16', attribution: GPU_ATTR };
    },
  };
}

function ctx(): SessionContext {
  return { session_id: 'ses_s5_release', project_path: '/s5/release', session_index: 4, session_injected: true,
    agent_name: 's5-release', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
    entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-11-08T12:00:00', recent_term_windows: new Map(),
    recentTurns: [], last_critical_check_at: null, message_count: 1 };
}

/** A project database built by the plugin's own path at `file`; returns the entry IDs it seeded. */
async function buildProject(file: string, uuid: string, name: string, seed: number): Promise<string[]> {
  const conn = openDatabase(file);
  const ids: string[] = [];
  try {
    expect(loadExtensions(conn).vecLoaded).toBe(true);
    expect(initializeProjectDatabase(conn).migrationResult.success).toBe(true);
    applyVecSchema(conn);
    seedProjectMeta(conn, name);
    conn.query("INSERT INTO project_meta (key, value) VALUES ('project_uuid', ?)").run(uuid);
    for (let i = 0; i < seed; i++) {
      ids.push((await writeEntry(conn, { type: 'decision', title: `seed ${i}`, content: `Seed decision ${i} for ${name}: release check.` },
        provider())).entry_id);
    }
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    conn.exec('PRAGMA journal_mode = DELETE');
  } finally {
    cleanupDb(conn);
  }
  return ids;
}

/** Rename the file away and back at once; the error code if Windows refuses because a handle is open. */
function renameNow(file: string): string {
  try { renameSync(file, `${file}.moved`); renameSync(`${file}.moved`, file); return 'renamed'; }
  catch (error) { return (error as NodeJS.ErrnoException).code ?? 'error'; }
}

let root: string, targetFile: string, local: Database, fed: Database, seeded: string[];

beforeEach(async () => {
  root = createIsolatedTestDir('s5-target-release-');
  // The target is built at a separate path and copied in: only the code under test ever opens targetFile.
  const build = join(root, 'target.build.db');
  seeded = await buildProject(build, TARGET, 'release-target', 3);
  mkdirSync(join(root, 'target', '.state'), { recursive: true });
  targetFile = join(root, 'target', '.state', 'sams.db');
  copyFileSync(build, targetFile);
  mkdirSync(join(root, 'source', '.state'), { recursive: true });
  await buildProject(join(root, 'source', '.state', 'sams.db'), SOURCE, 'release-source', 0);
  local = openDatabase(join(root, 'source', '.state', 'sams.db'));
  expect(loadExtensions(local).vecLoaded).toBe(true);
  fed = openFederation(root);
  registerProject(fed, SOURCE, join(root, 'source'), 'release-source');
  registerProject(fed, TARGET, join(root, 'target'), 'release-target');
});

afterEach(() => {
  closeCachedTargetDbs();
  cleanupDb(local);
  cleanupDb(fed);
});

const write = (content: string, p = provider()) => writeEntry(local,
  { type: 'observation', title: content.slice(0, 40), content, target_project: 'release-target' }, p, ctx(), fed, SOURCE);

describe('a cross-project write releases the target file when it returns (Windows handle property)', () => {
  test.if(WINDOWS)('write, update and supersede: the target renames immediately after each call, without garbage collection', async () => {
    const created = await write('Release check: a cross-project write.');
    expect(created.action).toBe('CREATE');
    expect(renameNow(targetFile)).toBe('renamed');

    const updated = await updateEntry(local, { entry_id: seeded[0]!, version: 1, content: 'Release check: an update.',
      target_project: 'release-target' }, provider(), ctx(), fed);
    expect(updated.version).toBe(2);
    expect(renameNow(targetFile)).toBe('renamed');

    const superseded = await supersedeEntry(local, { entry_id: seeded[1]!, new_content: 'Release check: a successor.',
      reason: 's5 release check', target_project: 'release-target' }, provider(), ctx(), fed, SOURCE);
    expect(superseded.new_entry_id).toContain(TARGET);
    expect(renameNow(targetFile)).toBe('renamed');
  });

  test.if(WINDOWS)('closeCachedTargetDbs (shutdown) closes a held target at once, and the old lease cannot close its replacement', () => {
    // Through the namespace, so this file still loads on a build without acquireTargetDb (where this test fails).
    const acquire = (federation as unknown as { acquireTargetDb: (path: string) => { db: Database; release(): void } }).acquireTargetDb;
    const old = acquire(targetFile);
    try {
      const statement = old.db.prepare('SELECT 1 AS n');
      closeCachedTargetDbs();
      expect((statement as unknown as { isFinalized: boolean }).isFinalized).toBe(true);
      expect(renameNow(targetFile)).toBe('renamed');
      const next = acquire(targetFile);
      try {
        old.release();
        old.release();
        expect(next.db.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
      } finally {
        next.release();
      }
      expect(renameNow(targetFile)).toBe('renamed');
    } finally {
      old.release();
    }
  });

  test.if(WINDOWS)('a target that fails to open (not a database) is closed before the error propagates', () => {
    const bad = join(root, 'bad', '.state', 'sams.db');
    mkdirSync(dirname(bad), { recursive: true });
    writeFileSync(bad, Buffer.alloc(4096, 0x5a)); // the open succeeds; the first pragma fails "file is not a database"
    // Every connection stays reachable, so garbage collection cannot close a leaked one before the rename looks.
    const seen = new Set<Database>();
    const exec = Database.prototype.exec;
    const spy = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, ...args: unknown[]) {
      seen.add(this);
      return (exec as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof exec);
    try {
      expect(() => federation.openTargetDb(bad)).toThrow();
      expect(seen.size).toBe(1);
      expect(renameNow(bad)).toBe('renamed');
    } finally {
      spy.mockRestore();
      for (const conn of seen) try { conn.close(); } catch { /* already closed */ }
    }
  });

  test.if(WINDOWS)('a failed call releases too: an update refused for a stale version leaves the target renameable', async () => {
    await expect(updateEntry(local, { entry_id: seeded[2]!, version: 7, content: 'stale', target_project: 'release-target' },
      provider(), ctx(), fed)).rejects.toThrow();
    expect(renameNow(targetFile)).toBe('renamed');
  });
});

describe('concurrent writes to one target share its connection and keep it until the last returns', () => {
  /** Counts sqlite-vec loads on the target file: one per opened target connection. */
  function countTargetOpens(): { count: () => number; restore: () => void } {
    const proto = Database.prototype as unknown as { loadExtension: (...a: unknown[]) => unknown };
    const original = proto.loadExtension;
    let n = 0;
    proto.loadExtension = function (this: Database, ...a: unknown[]) {
      if ((this as unknown as { filename: string }).filename === targetFile) n++;
      return original.apply(this, a);
    };
    return { count: () => n, restore: () => { proto.loadExtension = original; } };
  }

  test('a write that returns first does not close the connection a slower write still holds', async () => {
    const opens = countTargetOpens();
    try {
      // The slow call takes the connection first and holds it across its embedding wait; the fast call shares it and
      // returns first. A close on the fast call's return would fail the slow call's transaction.
      const slow = write('Concurrent release check: the slow write.', provider(() => 60));
      await new Promise(resolve => setTimeout(resolve, 5));
      const fast = await write('Concurrent release check: the fast write.', provider(() => 0));
      expect(fast.action).toBe('CREATE');
      const slowResult = await slow;
      expect(slowResult.action).toBe('CREATE');
      expect(opens.count()).toBe(1);
    } finally {
      opens.restore();
    }
    const check = new Database(targetFile, { readonly: true });
    try {
      const rows = check.query("SELECT title FROM state_entries WHERE title LIKE 'Concurrent release check%' ORDER BY id").all();
      expect(rows.length).toBe(2);
    } finally {
      check.close();
    }
  });

  test.if(WINDOWS)('after both concurrent writes return, the target renames immediately', async () => {
    await Promise.all([write('Concurrent pair A.', provider(() => 20)), write('Concurrent pair B.', provider(() => 5))]);
    expect(renameNow(targetFile)).toBe('renamed');
  });

  test('a later write opens a new connection after the last holder released the previous one', async () => {
    const opens = countTargetOpens();
    try {
      await write('Sequential release check 1.');
      await write('Sequential release check 2.');
      expect(opens.count()).toBe(2);
    } finally {
      opens.restore();
    }
  });
});

describe('raw statements on long-lived connections are finalized', () => {
  /**
   * Records statements made by prepare() outside query() on the given connections, as the CP-125 site probe did. It
   * wraps each connection's own methods, not Database.prototype: watchStatements (core/slow-statement.ts) gives every
   * connection it watches its own prepare/query, bound to the prototype methods at open, so a later prototype patch
   * never sees those calls. On Bun 1.3.14 query() goes through prepare(); the depth count keeps those out.
   */
  function rawPrepares(...connections: Database[]): { statements: () => { isFinalized?: boolean }[]; restore: () => void } {
    const made: { isFinalized?: boolean }[] = [];
    const restores: (() => void)[] = [];
    let inQuery = 0;
    for (const connection of connections) {
      const conn = connection as unknown as Record<'query' | 'prepare', (...a: unknown[]) => unknown>;
      const own = { query: Object.getOwnPropertyDescriptor(conn, 'query'), prepare: Object.getOwnPropertyDescriptor(conn, 'prepare') };
      const query = conn.query, prepare = conn.prepare;
      conn.query = function (this: Database, ...a: unknown[]) { inQuery++; try { return query.apply(this, a); } finally { inQuery--; } };
      conn.prepare = function (this: Database, ...a: unknown[]) {
        const statement = prepare.apply(this, a) as { isFinalized?: boolean };
        if (!inQuery) made.push(statement);
        return statement;
      };
      restores.push(() => {
        for (const key of ['query', 'prepare'] as const) {
          if (own[key]) Object.defineProperty(conn, key, own[key]!); else delete (conn as Partial<typeof conn>)[key];
        }
      });
    }
    return { statements: () => made, restore: () => { for (const restore of restores) restore(); } };
  }

  test('a local write leaves no raw prepared statement unfinalized on the home connection (write/pipeline.ts INSERT)', async () => {
    const raw = rawPrepares(local, fed);
    try {
      const result = await writeEntry(local, { type: 'observation', title: 'local', content: 'A local write, not cross-project.' },
        provider(), ctx(), fed, SOURCE);
      expect(result.action).toBe('CREATE');
      expect(raw.statements().length).toBeGreaterThan(0);
      expect(raw.statements().filter(statement => !statement.isFinalized)).toEqual([]);
    } finally {
      raw.restore();
    }
  });

  test('createCrossProjectNotification leaves no unfinalized statement on the federation connection', () => {
    const raw = rawPrepares(fed);
    try {
      createCrossProjectNotification(fed, SOURCE, TARGET, 'title', `${TARGET}:9`, 'agent');
      expect(raw.statements().length).toBe(1);
      expect(raw.statements()[0]!.isFinalized).toBe(true);
      expect(fed.query('SELECT COUNT(*) AS n FROM cross_project_notifications').get()).toEqual({ n: 1 });
    } finally {
      raw.restore();
    }
  });
});
