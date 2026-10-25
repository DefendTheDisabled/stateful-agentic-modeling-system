import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { resetVec0Tables } from '../../src/core/schema.js';
import { writerDb, seedState, seedFile, seedSession, plant, status, provenance, rawVector } from '../fixtures/cp106-writer-fixture.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
for (const retained of ['vec_state_entries', 'vec_project_files', 'vec_session_messages']) {
  test(`U3 S4 row 5: reset preserves status/provenance only for failed drop ${retained}`, () => {
    const db = writerDb(); opened.push(db);
    const rows = [
      { table: 'vec_state_entries', id: seedState(db, 'state').id, text: 'state' },
      { table: 'vec_project_files', id: seedFile(db, 'file'), text: 'file' },
      { table: 'vec_session_messages', id: seedSession(db, 'session'), text: 'session' },
    ];
    for (const row of rows) plant(db, row.table, row.id, row.text);
    const before = rawVector(db, retained, rows.find(row => row.table === retained)!.id);
    let failures = 0;
    const observed = new Proxy(db, { get(target, property) {
      if (property === 'exec') return (sql: string) => {
        if (sql === `DROP TABLE IF EXISTS "${retained}"`) { failures++; throw new Error('injected failed drop'); }
        return target.exec(sql);
      };
      const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    resetVec0Tables(observed); expect(failures).toBe(1);
    for (const row of rows) {
      expect(status(db, row.table, row.id)).toBe(row.table === retained ? 'complete' : 'pending');
      expect(provenance(db, row.table, row.id) !== null).toBe(row.table === retained);
      expect(rawVector(db, row.table, row.id)).toEqual(row.table === retained ? before : null);
    }
  });
}
