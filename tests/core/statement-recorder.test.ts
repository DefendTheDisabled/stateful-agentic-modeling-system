/** The shared SQLite statement recorder (tests/fixtures/statement-recorder.ts) that several tests' instruments use. */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { FinalizingDatabase } from '../../src/core/database.js';
import { watchStatements } from '../../src/core/slow-statement.js';
import { recordStatements } from '../fixtures/statement-recorder.js';

test('records one query() and one prepare() once each on a plain connection, and restores the prototype', () => {
  const before = { prepare: Database.prototype.prepare, query: Database.prototype.query };
  const db = new Database(':memory:');
  const recorder = recordStatements(conn => conn === db);
  try {
    db.query('SELECT 1 AS n').get();
    db.prepare('SELECT 2 AS n').get();
  } finally { recorder.restore(); }
  expect(recorder.statements).toHaveLength(2);
  expect({ prepare: Database.prototype.prepare, query: Database.prototype.query }).toEqual(before);
  db.close();
});

for (const [label, open] of [
  ['a watched connection', () => watchStatements(new Database(':memory:'), 'recorder-test')],
  ['a FinalizingDatabase', () => new FinalizingDatabase(':memory:')],
] as const) test(`${label} opened under the recorder keeps working, unrecorded, after restore`, () => {
  const recorder = recordStatements();
  const db: Database = open();
  try {
    expect(db.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
  } finally { recorder.restore(); }
  const counted = recorder.statements.length;
  expect(counted).toBeGreaterThan(0);
  // The connection bound the recorder's functions when it opened; they must now forward, not break it.
  expect(db.query('SELECT 2 AS n').get()).toEqual({ n: 2 });
  expect(db.prepare('SELECT 3 AS n').get()).toEqual({ n: 3 });
  expect(recorder.statements).toHaveLength(counted);
  db.close();
});
