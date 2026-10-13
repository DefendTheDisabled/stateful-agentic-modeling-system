import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { getLoadablePath } from 'sqlite-vec';
import { loadExtensions } from '../../src/core/database.js';

/** CP-stm-082 T6: exercise the engine, without the Layer 3 validator. */
describe('CP-stm-082 SQL/native extension-loading boundary', () => {
  for (const queryOnly of [false, true]) {
    test(`native loading works but SQL loading remains unauthorized (query_only=${queryOnly})`, () => {
      const db = new Database(':memory:');
      const nativePath = getLoadablePath();
      const missingPath = join(dirname(nativePath), 'cp082-definitely-missing-extension.dll');
      expect(existsSync(nativePath)).toBe(true);
      expect(existsSync(missingPath)).toBe(false);
      try {
        if (queryOnly) db.exec('PRAGMA query_only = ON');
        expect(db.prepare('PRAGMA query_only').get()).toEqual({ query_only: queryOnly ? 1 : 0 });
        expect(() => db.prepare('SELECT vec_version()').get()).toThrow(/no such function/iu);

        const sqlSpellings = ['load_extension', 'LOAD_EXTENSION', '"load_extension"', '[LOAD_EXTENSION]', '`load_extension`'];
        const assertSqlBlocked = () => {
          for (const spelling of sqlSpellings) {
            for (const path of [nativePath, missingPath]) {
              expect(() => db.prepare(`SELECT ${spelling}(?)`).get(path)).toThrow(/not authorized/iu);
              expect(() => db.prepare(`SELECT ${spelling}(?, ?)`).get(path, 'sqlite3_vec_init')).toThrow(/not authorized/iu);
            }
          }
        };

        assertSqlBlocked();
        // A refused SQL load of a real DLL must not have loaded it as a side effect.
        expect(() => db.prepare('SELECT vec_version()').get()).toThrow(/no such function/iu);
        let missingNativeError: unknown;
        try { db.loadExtension(missingPath); } catch (error) { missingNativeError = error; }
        expect(missingNativeError).toBeInstanceOf(Error);
        expect((missingNativeError as Error).message).not.toMatch(/not authorized/iu);

        // Mandatory native positive: this suite must fail, not skip, if vec0 is unavailable.
        expect(loadExtensions(db)).toEqual({ vecLoaded: true });
        expect(db.prepare('SELECT vec_version() AS version').get()).toEqual({ version: 'v0.1.9' });
        assertSqlBlocked();
        expect(db.prepare('SELECT vec_version() AS version').get()).toEqual({ version: 'v0.1.9' });
      } finally { db.close(); }
    });
  }
});
