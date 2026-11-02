/** Exact-ID remote hydration uses the same statement-owning lease as ranked search. */
import { describe, expect, spyOn, test } from 'bun:test';
import { Database, type Statement } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import { SearchLeaseDatabase } from '../../src/core/search-scope.js';
import { hybridSearch } from '../../src/read/search.js';
import { fixture, federationFixture, seed, UUID, OTHER } from '../fixtures/cp084.js';

const windows = process.platform === 'win32' ? test : test.skip;
const moveBack = (path: string) => { renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path); };
describe('CP114 exact-ID lease', () => {
  for (const kind of ['success', 'filtered', 'read-error'] as const) windows(`${kind}: the actual remote row statement is owned and finalized`, async () => {
    const local = fixture().db, fed = federationFixture(), remote = fed.project('other', OTHER);
    seed(remote.db, 1, { entry_id: `${OTHER}:1`, content: 'lease proof', type: 'working_model' });
    remote.db.close(); Bun.gc(true);
    // Existing Windows calibration in temporary-connection-lifecycle.test.ts proves an
    // unfinalized prepare blocks this observation; fixture setup must already release it.
    expect(() => moveBack(remote.dbPath)).not.toThrow();
    const owners: Database[] = [], statements: Statement[] = [];
    const original = Database.prototype.query;
    let faulted = false;
    const spy = spyOn(Database.prototype, 'query').mockImplementation(function(this: Database, sql: string, ...args: unknown[]) {
      const statement = (original as (...a: unknown[]) => Statement).call(this, sql, ...args);
      if (this.filename.replaceAll('\\', '/').toLowerCase() !== remote.dbPath.replaceAll('\\', '/').toLowerCase()
        || sql.trim() !== 'SELECT * FROM state_entries WHERE entry_id = ?') return statement;
      owners.push(this); statements.push(statement);
      if (kind !== 'read-error' || faulted) return statement;
      faulted = true;
      return new Proxy(statement, { get(target, key) {
        if (key === 'get') return () => { throw new Error('fixture exact row read failed'); };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } as any);
    try {
      const out = await hybridSearch(local, { query: 'other:1', cross_project: true, project_ids: [OTHER],
        ...(kind === 'filtered' ? { type: 'decision' as const } : {}) }, null,
      { session_index: 7, current_phase: null, project_id: 'own-name', project_uuid: UUID }, false, fed.fed, undefined, undefined, { family: 'b2c' });
      // No GC, sleep, retry or unrelated work between the call and the real-file observation.
      expect(() => moveBack(remote.dbPath)).not.toThrow();
      expect(owners.length).toBeGreaterThan(0);
      expect(owners.every(owner => owner instanceof SearchLeaseDatabase)).toBe(true);
      expect(statements.every(statement => (statement as Statement & { isFinalized: boolean }).isFinalized)).toBe(true);
      if (kind === 'success') expect(out.results.map(row => row.entry_id)).toEqual([`${OTHER}:1`]);
      else expect(out.results).toEqual([]);
      expect(faulted).toBe(kind === 'read-error');
    } finally { spy.mockRestore(); Bun.gc(true); local.close(); fed.close(); }
  });
});
