import { describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { hybridSearch, searchStateProject, type SearchCallObservation, type StateSearchPage } from '../../src/read/search.js';
import type { StateSearchPlan } from '../../src/read/search-owl-production.js';
import { fixture, seed, UUID } from '../fixtures/cp084.js';

describe('CP114 per-call output state', () => {
  for (const route of ['metadata', 'exact_id'] as const) test(`${route} cannot inherit a previous lane or regime`, async () => {
    const { db } = fixture();
    seed(db, 1);
    const observation: SearchCallObservation = { family: 'owl', route: 'ranked', targets: [], regime: 'owl',
      regime_reason: { reason: 'query_embedding_missed', detail: 'service_starting' } };
    const page: StateSearchPage = { regime: 'owl', owl: { lane: [{ entry_id: 'stale:1' }] } as any };
    try {
      await hybridSearch(db, route === 'metadata' ? {} : { query: `${UUID}:1` }, null,
        { project_id: 'own-name', project_uuid: UUID } as any, false, undefined, undefined, undefined,
        { family: 'b2c' }, observation, undefined, page);
      expect(page).toEqual({});
      expect(observation.route).toBe(route);
      expect(observation.regime).toBeUndefined();
      expect(observation.regime_reason).toBeUndefined();
    } finally { db.close(); }
  });

  test('an exhaustive-body failure retains unreadable-metadata disclosure through L1', async () => {
    const { db } = fixture();
    seed(db, 1, { content: 'quillon gantry', title: 'quillon' });
    const unavailable = [{ project_id: 'own-name', reason: 'error' as const }];
    const plan: StateSearchPlan = { regime: 'b2c-words', query: { vector: null, space: null }, metadataUnavailable: unavailable };
    const original = Database.prototype.query;
    let faulted = false, observed: any;
    const spy = spyOn(Database.prototype, 'query').mockImplementation(function(this: Database, sql: string, ...args: unknown[]) {
      if (this === db && !faulted && sql.includes('se.version') && sql.includes('FROM state_entries se WHERE')) {
        faulted = true;
        throw new Error('fixture exhaustive narrow select failure');
      }
      return (original as (...a: unknown[]) => any).call(this, sql, ...args);
    } as any);
    try {
      const out = await searchStateProject(db, { query: 'quillon' }, null,
        { project_id: 'own-name', project_uuid: UUID } as any, false, undefined, undefined, undefined,
        undefined, { plan, observe: value => { observed = value; } });
      expect(faulted).toBe(true);
      expect(out.space_metadata_unavailable).toEqual(unavailable);
      expect(observed.family).toBe('l1');
      expect(observed.regime).toBe('b2c-words');
      expect(observed.fallback).toContain('fixture exhaustive narrow select failure');
      expect(out.results.map(row => row.entry_id)).toEqual([`${UUID}:1`]);
    } finally { spy.mockRestore(); db.close(); }
  });
});
