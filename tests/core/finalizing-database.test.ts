/**
 * FinalizingDatabase (core/database.ts): close() finalizes every statement the connection prepared, so a closed
 * connection keeps nothing of its file open. The control pairs give a plain Database and a FinalizingDatabase the same
 * statements, held by the test so that no garbage collection can finalize them, and expect opposite results.
 *
 * Mechanism (Bun 1.3.14, evidence/cp125/handle-sites/raw/bun-close-forms.json): Bun's close() finalizes only the first
 * 20 distinct query() texts it caches; a 21st text, or any prepare() statement, is finalized by garbage collection
 * alone, and until then Windows refuses to rename the file (EBUSY). A POSIX rename succeeds on an open file, so the
 * rename checks run on Windows; the finalization checks run everywhere.
 *
 * Bun 1.4.2 and 1.4.4 (measured 2026-11-20): the query cache still holds 20 texts, but close() also finalizes the
 * query() statements the cache has evicted, so the 21-text pair no longer discriminates there and its plain half is
 * expected to release the file; a prepare() statement still stays open until garbage collection, so the prepare() pair
 * remains the discriminating control. The version test below is calibrated on those three Buns only.
 */
import { describe, expect, test } from 'bun:test';
import { Database, type Statement } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { FinalizingDatabase } from '../../src/core/database.js';
import { SearchLeaseDatabase } from '../../src/core/search-scope.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const WINDOWS = process.platform === 'win32';
/** Bun 1.3's close() leaves the query() statements its 20-text cache evicted to garbage collection; 1.4.2 and 1.4.4
 * finalize them too (see header). */
const CLOSE_LEAVES_EVICTED_QUERIES = Bun.version.startsWith('1.3.');

function renameNow(file: string): string {
  try { renameSync(file, `${file}.moved`); renameSync(`${file}.moved`, file); return 'renamed'; }
  catch (error) { return (error as NodeJS.ErrnoException).code ?? 'error'; }
}

function freshFile(): string {
  const file = join(createIsolatedTestDir('finalizing-db-'), 'f.db');
  const setup = new Database(file, { create: true });
  setup.exec('CREATE TABLE t (n INTEGER)');
  setup.close();
  return file;
}

/** Runs `texts` distinct query() texts and `prepares` raw prepare() statements; returns every statement made. */
function exercise(db: Database, texts: number, prepares: number): Statement[] {
  const kept: Statement[] = [];
  for (let i = 0; i < texts; i++) { const s = db.query(`SELECT ${i} AS n FROM t`); s.all(); kept.push(s); }
  for (let i = 0; i < prepares; i++) { const s = db.prepare(`SELECT ${i} + 1000 AS n FROM t`); s.all(); kept.push(s); }
  return kept;
}

describe('FinalizingDatabase close()', () => {
  test('finalizes every statement it prepared, through query() and prepare(), including the 21st query text', () => {
    const db = new FinalizingDatabase(freshFile());
    const kept = exercise(db, 21, 2);
    expect(kept.every(s => !(s as unknown as { isFinalized: boolean }).isFinalized)).toBe(true);
    db.close();
    expect(kept.every(s => (s as unknown as { isFinalized: boolean }).isFinalized)).toBe(true);
  });

  test('a statement the caller already finalized is skipped', () => {
    const db = new FinalizingDatabase(freshFile());
    const [s] = exercise(db, 0, 1);
    s!.finalize();
    expect(() => db.close()).not.toThrow();
  });

  test('SearchLeaseDatabase is a FinalizingDatabase', () => {
    const lease = new SearchLeaseDatabase(freshFile(), { readonly: true });
    expect(lease).toBeInstanceOf(FinalizingDatabase);
    lease.close();
  });
});

describe('control pairs: the same statements, a plain Database versus a FinalizingDatabase (Windows rename)', () => {
  test.if(WINDOWS)('20 distinct query texts: both release the file (Bun finalizes its 20 cached statements)', () => {
    for (const Kind of [Database, FinalizingDatabase]) {
      const file = freshFile(), db = new Kind(file);
      const kept = exercise(db, 20, 0);
      db.close();
      expect(renameNow(file)).toBe('renamed');
      expect(kept.length).toBe(20);
    }
  });

  test.if(WINDOWS)('21 distinct query texts alone: on Bun 1.3 the plain Database keeps the file open; the FinalizingDatabase never does', () => {
    const plainFile = freshFile(), plain = new Database(plainFile);
    const plainKept = exercise(plain, 21, 0);
    plain.close();
    expect(renameNow(plainFile)).toBe(CLOSE_LEAVES_EVICTED_QUERIES ? 'EBUSY' : 'renamed');

    const finFile = freshFile(), fin = new FinalizingDatabase(finFile);
    const finKept = exercise(fin, 21, 0);
    fin.close();
    expect(renameNow(finFile)).toBe('renamed');
    expect(plainKept.length + finKept.length).toBe(42);
  });

  test.if(WINDOWS)('one unfinalized prepare() alone: the plain Database keeps the file open; the FinalizingDatabase does not', () => {
    const plainFile = freshFile(), plain = new Database(plainFile);
    const plainKept = exercise(plain, 0, 1);
    plain.close();
    expect(renameNow(plainFile)).toBe('EBUSY');

    const finFile = freshFile(), fin = new FinalizingDatabase(finFile);
    const finKept = exercise(fin, 0, 1);
    fin.close();
    expect(renameNow(finFile)).toBe('renamed');
    expect(plainKept.length + finKept.length).toBe(2);
  });
});
