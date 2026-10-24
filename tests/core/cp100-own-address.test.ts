/**
 * CP-stm-100 audit findings 1-2 (relay 2026-10-24T04-35): own-project numbers resolve exactly as resolveEntryIds
 * resolves the canonical address, on both surfaces (A-start, A-read), and a failed size read in the task block degrades
 * the line instead of aborting the start.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { ownProjectForms, resolveOwnNumbers } from '../../src/core/citations.js';
import { resolveEntryIds } from '../../src/read/tools.js';
import { citedNotCurrent } from '../../src/read/cited-currency.js';
import { resolveHeldCurrency } from '../../src/injection/snapshot.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { selectTaskBlock } from '../../src/injection/start-index.js';

const U = '11111111-1111-4111-8111-111111111111';
const T = '2026-10-14T12:00:00.000Z';
let db: Database;

function seedRow(target: Database, entryId: string, options: Partial<{ type: string; invalid: string; parent: number; tokens: number }> = {}): number {
  return Number(target.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    epistemic_status,injection_priority,created_at,modified_at,invalid_at,supersedes_id,estimated_tokens,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent')`).run(
    entryId, options.type ?? 'observation', null, `Title ${entryId}`, `Body ${entryId}`, `Summary ${entryId}`,
    JSON.stringify({ compact_summary_source: 'agent_generated' }), options.invalid ? 'superseded' : 'asserted', 'SEARCH_AVAILABLE',
    '2026-10-01 00:00:00', '2026-10-01 00:00:00', options.invalid ?? null, options.parent ?? null, options.tokens ?? 100,
  ).lastInsertRowid);
}

/** project_uuid U, a legacy project_id and a later project_name: the layout resolveEntryIds' prefix order serves. */
function legacyWorld(target: Database): void {
  seedProjectMeta(target, 'old-name');
  target.exec(`UPDATE project_meta SET value = 'new-name' WHERE key = 'project_name'`);
  target.exec(`INSERT OR REPLACE INTO project_meta(key, value) VALUES ('project_uuid', '${U}')`);
  const one = seedRow(target, 'old-name:1', { invalid: '2026-10-02 00:00:00' });   // legacy-prefixed, superseded by U:2
  seedRow(target, `${U}:2`, { parent: one });
  seedRow(target, `${U}:3`);                                                     // current, canonical
  seedRow(target, `${U}:5`, { type: 'context_consolidated' });                   // inactive only
  seedRow(target, `${U}:7`, { type: 'context_consolidated' });                   // inactive canonical row...
  seedRow(target, 'old-name:7');                                                 // ...with a valid legacy twin
  seedRow(target, `${U}:8`);                                                     // valid canonical with a valid legacy twin (control)
  seedRow(target, 'old-name:8');
  seedRow(target, 'new-name:9');                                                 // display-name-prefixed row
}

beforeEach(() => { db = createTestDb().db; legacyWorld(db); });
afterEach(() => cleanupDb(db));

describe('resolveOwnNumbers equals resolveEntryIds on the canonical address', () => {
  test('first physically present row decides, inactive is no entry, project_id and name prefixes are tried', () => {
    const forms = ownProjectForms(db);
    expect(forms).toEqual({ name: 'new-name', uuid: U, canonical: U, prefixes: [U, 'old-name', 'new-name'] });
    const numbers = ['1', '2', '3', '4', '5', '7', '8', '9', '123456789012345678901'];
    const batched = resolveOwnNumbers(db, forms, numbers);
    const reference = resolveEntryIds(db, numbers.map(n => `${U}:${n}`));
    numbers.forEach((n, i) => {
      const ref = reference[i];
      expect(batched.get(n)?.entry_id ?? null).toBe('stored_id' in ref ? ref.stored_id : null);
    });
    // The two audit fixtures, stated directly.
    expect(batched.get('1')?.entry_id).toBe('old-name:1');
    expect(batched.get('7')).toBeNull();
    expect(batched.get('8')?.entry_id).toBe(`${U}:8`);
  });
});

describe('A-read: citedNotCurrent', () => {
  test('a legacy-prefixed superseded entry is superseded, not missing; an inactive canonical row is no entry', () => {
    const items = citedNotCurrent(db, `${U}:50`, 'See new-name:1, New-name:7, new-name:8, new-name:4, new-name:9 and new-name:3.');
    expect(items).toEqual([
      { id: 'new-name:1', state: 'superseded', current_successor: 'new-name:2' },
      { id: 'new-name:7', state: 'not_found', current_successor: null },
      { id: 'new-name:4', state: 'not_found', current_successor: null },
    ]);
  });

  test('forms come from the home database passed in, not from any other connection', () => {
    const other = createTestDb().db;
    try {
      seedProjectMeta(other, 'elsewhere');
      other.exec(`UPDATE project_meta SET value = 'elsewhere' WHERE key = 'project_name'`);
      seedRow(other, 'elsewhere:1', { invalid: '2026-10-02 00:00:00' });
      expect(citedNotCurrent(other, 'elsewhere:2', 'new-name:1 elsewhere:1')).toEqual([
        { id: 'elsewhere:1', state: 'retired', current_successor: null },
      ]);
    } finally { cleanupDb(other); }
  });
});

describe('A-start: resolveHeldCurrency', () => {
  test('an inactive canonical row is not passed over for a valid legacy twin', () => {
    const data = readSnapshotData(db, T);
    const currency = resolveHeldCurrency(db, data, ['new-name:1 new-name:7 new-name:8 new-name:4 new-name:9'], 'new-name', U);
    expect(currency.checked).toBe(true);
    expect(currency.states['1']).toEqual({ state: 'superseded', current_successor: `${U}:2` });
    expect(currency.states['7']).toEqual({ state: 'not_found', current_successor: null });
    expect(currency.states['8']).toEqual({ state: 'current', current_successor: null });
    expect(currency.states['4']).toEqual({ state: 'not_found', current_successor: null });
    expect(currency.states['9']).toEqual({ state: 'current', current_successor: null });
  });
});

describe('Part B: a failed size read degrades the line', () => {
  /** Delegates every call unchanged, except that executing the size statement's get() throws. */
  function failingSizeReads(target: Database): Database {
    return new Proxy(target, {
      get(t, p) {
        if (p === 'query') {
          return (sql: string) => {
            const statement = t.query(sql);
            if (!sql.includes('SELECT estimated_tokens FROM state_entries')) return statement;
            return new Proxy(statement, {
              get(s, k) {
                if (k === 'get') return () => { throw new Error('busy during token lookup'); };
                const v = (s as any)[k]; return typeof v === 'function' ? v.bind(s) : v;
              },
            });
          };
        }
        const v = (t as any)[p]; return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as Database;
  }
  const input = (target: Database) => {
    const data = readSnapshotData(db, T);
    return { db: target, data, project: 'new-name', uuid: U, opening: 'Look at new-name:3 please.', budget: 8000, capacity: 32000,
      poolIds: new Set([`${U}:3`]), heldFull: new Set<string>(), summaryShown: new Set<string>(), recentShown: new Set<string>(), curated: new Set<string>() };
  };

  test('control: the pool entry renders in full with its size', () => {
    const block = selectTaskBlock(input(db));
    expect(block.state).toBe('rendered');
    expect(block.lines[0]).toStartWith('- new-name:3 · current · Title ');
    expect(block.lines[0]).toContain(' · 100 tokens — ');
    expect(block.rendered).toEqual([`${U}:3`]);
  });

  test('the same call with failing size reads renders the line without the size and does not throw', () => {
    const block = selectTaskBlock(input(failingSizeReads(db)));
    expect(block.state).toBe('rendered');
    expect(block.lines[0]).toStartWith('- new-name:3 · current · Title ');
    expect(block.lines[0]).not.toContain(' tokens — ');
    expect(block.rendered).toEqual([`${U}:3`]);
  });
});
