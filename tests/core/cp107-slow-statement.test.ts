import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SAMS_LOG_ROOT, samsDebug } from '../../src/core/debug.js';
import { watchStatements, type StatementTiming } from '../../src/core/slow-statement.js';
import { openDatabase, openReadonly, openInternal, openExistingDatabase, FinalizingDatabase } from '../../src/core/database.js';
import { openFederation, openFederationReadonly } from '../../src/core/federation.js';
import { openSessionDatabase } from '../../src/host/v2/session-db.js';
import { v2Database } from '../host/v2/fixtures/v2-db.js';

function observed(options: { thresholdMs?: number; step?: number } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE data(id INTEGER PRIMARY KEY, body TEXT)');
  const records: StatementTiming[] = [];
  let calls = 0;
  watchStatements(db, 'fixture', { thresholdMs: options.thresholdMs ?? 0,
    now: () => calls++ * (options.step ?? 1_001), onStatement: row => records.push(row) });
  return { db, records, calls: () => calls };
}

test('prepare and cached query retain statement identity and all result/binding shapes', () => {
  const { db, records, calls } = observed();
  try {
    const insert = db.prepare('INSERT INTO data(body) VALUES (?)');
    expect(insert.run('private-bound-value').changes).toBe(1);
    const query = db.query('SELECT body FROM data WHERE id = ?');
    expect(db.query('SELECT body FROM data WHERE id = ?')).toBe(query);
    expect(query.get(1)).toEqual({ body: 'private-bound-value' });
    expect(query.get(99)).toBeNull();
    expect(query.all(1)).toEqual([{ body: 'private-bound-value' }]);
    expect(query.values(1)).toEqual([['private-bound-value']]);
    expect(records.map(row => [row.method, row.rows, row.changes])).toEqual([
      ['run', null, 1], ['get', 1, null], ['get', 0, null], ['all', 1, null], ['values', 1, null],
    ]);
    expect(calls()).toBe(10); // exactly two clock reads per execution, not per cache lookup
    expect(JSON.stringify(records)).not.toContain('private-bound-value');
    expect(records.every(row => row.database === ':memory:' && row.label === 'fixture')).toBeTrue();
  } finally { db.close(); }
});

test('exec/run preserve multi-statements, positional/array/named bindings and changes', () => {
  const { db, records } = observed();
  const control = new Database(':memory:');
  try {
    control.exec('CREATE TABLE data(id INTEGER PRIMARY KEY, body TEXT)');
    const sql = "INSERT INTO data VALUES (1,'one'); INSERT INTO data VALUES (2,'two')";
    const changed = control.exec(sql).changes;
    expect(db.exec(sql).changes).toBe(changed);
    expect((db.run as any)('INSERT INTO data VALUES (?,?)', 3, 'three').changes).toBe(1);
    expect(db.run('INSERT INTO data VALUES (?,?)', [4, 'four']).changes).toBe(1);
    expect((db.run as any)('INSERT INTO data VALUES ($id,$body)', { $id: 5, $body: 'five' }).changes).toBe(1);
    expect(records.map(row => row.changes)).toEqual([changed, 1, 1, 1]);
    expect(records.map(row => row.method)).toEqual(['exec', 'run', 'run', 'run']);
  } finally { db.close(); control.close(); }
});

test('strict over-1000-ms threshold discriminates the equal and over cases', () => {
  for (const [step, count] of [[1_000, 0], [1_000.01, 1]] as const) {
    const { db, records } = observed({ thresholdMs: 1_000, step });
    try { db.query('SELECT 1').get(); expect(records).toHaveLength(count); }
    finally { db.close(); }
  }
});

test('iterate and direct Statement iteration time each next, not consumer work', () => {
  const { db, records, calls } = observed();
  try {
    const statement = db.prepare('SELECT 1 n UNION ALL SELECT 2');
    const iterator = statement.iterate();
    expect(calls()).toBe(0);
    expect(iterator.next()).toEqual({ value: { n: 1 }, done: false });
    expect(iterator.next()).toEqual({ value: { n: 2 }, done: false });
    expect(iterator.next().done).toBeTrue();
    expect(records.map(row => row.rows)).toEqual([1, 1, 0]);
    records.length = 0;
    expect([...statement]).toEqual([{ n: 1 }, { n: 2 }]);
    expect(records.map(row => row.rows)).toEqual([1, 1, 0]);
    expect(calls()).toBe(12);
    for (const _row of statement.iterate()) break;
    expect(statement.all()).toEqual([{ n: 1 }, { n: 2 }]); // early return retains cursor cleanup
  } finally { db.close(); }
});

test('profiling mode includes ReadFile deltas and no result content named changes', () => {
  const records: StatementTiming[] = [];
  let io = 0;
  const db = watchStatements(new Database(':memory:'), 'profile', {
    thresholdMs: 0, sampleIo: () => io += 7, onStatement: row => records.push(row),
  });
  try {
    expect(db.query('SELECT ? changes').get('private-result')).toEqual({ changes: 'private-result' });
    expect(records[0].readOperations).toBe(7);
    expect(records[0].changes).toBeNull();
    expect(JSON.stringify(records)).not.toContain('private-result');
  } finally { db.close(); }
});

test('a failed execution records failure metadata, never its error text or bound values', () => {
  const { db, records } = observed();
  try {
    const insert = db.prepare('INSERT INTO data(id,body) VALUES (?,?)');
    insert.run(1, 'kept');
    expect(() => insert.run(1, 'private-failure-value')).toThrow();
    expect(records[1]).toMatchObject({ failed: true, rows: null, changes: null, sql: 'INSERT INTO data(id,body) VALUES (?,?)' });
    expect(JSON.stringify(records)).not.toContain('private-failure-value');
  } finally { db.close(); }
});

test('SQL preview is original/unexpanded, whitespace collapsed and capped at 200 characters', () => {
  const { db, records } = observed();
  try {
    const sql = `SELECT  ?\n AS value /* ${'sql'.repeat(150)} */`;
    db.prepare(sql).get('do-not-log-this');
    expect(records[0].sql).toBe(sql.replace(/\s+/g, ' ').trim().slice(0, 200));
    expect(records[0].sql).toHaveLength(200);
    expect(JSON.stringify(records)).not.toContain('do-not-log-this');
  } finally { db.close(); }
});

test('as(), safeIntegers(), transactions, finalization and SQL errors retain their behavior', () => {
  const { db } = observed();
  try {
    class Row { declare id: number; }
    const statement = db.prepare('SELECT 1 id');
    expect(statement.as(Row) as unknown).toBe(statement);
    expect(statement.get()).toBeInstanceOf(Row);
    const large = db.prepare('SELECT 9007199254740993 n') as any;
    expect(large.safeIntegers(true).get()).toEqual({ n: 9007199254740993n });
    const insert = db.prepare('INSERT INTO data(body) VALUES (?)');
    db.transaction(() => { insert.run('kept'); })();
    expect(() => db.transaction(() => { insert.run('rolled-back'); throw new Error('rollback'); })()).toThrow('rollback');
    expect(db.query('SELECT COUNT(*) n FROM data').get()).toEqual({ n: 1 });
    statement.finalize();
    expect(() => statement.get()).toThrow();
    expect(() => db.prepare('SELECT nonexistent FROM data')).toThrow();
  } finally { db.close(); }
});

test('transaction controller BEGIN/COMMIT/SAVEPOINT/ROLLBACK calls are individually watched on both Buns', () => {
  const { db, records } = observed();
  try {
    const insert = db.prepare('INSERT INTO data(body) VALUES (?)');
    const nested = db.transaction(() => insert.run('nested'));
    db.transaction(() => { insert.run('outer'); nested(); }).immediate();
    const sql = records.map(row => row.sql.toUpperCase());
    expect(sql.some(text => text.startsWith('BEGIN IMMEDIATE'))).toBeTrue();
    expect(sql.filter(text => text.startsWith('COMMIT'))).toHaveLength(1);
    expect(sql.some(text => text.startsWith('SAVEPOINT'))).toBeTrue();
    expect(sql.some(text => text.startsWith('RELEASE'))).toBeTrue();
    expect(() => db.transaction(() => { insert.run('rollback'); throw new Error('roll me back'); })()).toThrow('roll me back');
    expect(records.some(row => row.sql.toUpperCase().startsWith('ROLLBACK'))).toBeTrue();
    expect(db.query('SELECT COUNT(*) n FROM data').get()).toEqual({ n: 2 });
  } finally { db.close(); }
});

test('repeated registration is idempotent; failures in log/clock/counter cannot change outcomes', () => {
  for (const seam of ['onStatement', 'now', 'sampleIo'] as const) {
    const db = new Database(':memory:');
    let clock = 0;
    const sentinel = new Error('original SQL failure, not a diagnostic failure');
    const failing = db.prepare('SELECT 2');
    failing.get = () => { throw sentinel; };
    const prepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => sql === 'fail' ? failing : prepare(sql);
    const options: any = { thresholdMs: 0, now: () => clock += 1_001, onStatement: () => {} };
    options[seam] = () => { throw new Error('diagnostic failure'); };
    watchStatements(db, 'failure', options);
    const wrapped = db.query;
    watchStatements(db, 'ignored', { onStatement: () => { throw new Error('must not replace'); } });
    expect(db.query).toBe(wrapped);
    try {
      expect(db.query('SELECT 1 n').get()).toEqual({ n: 1 });
      let error: unknown;
      try { db.prepare('fail').get(); } catch (caught) { error = caught; }
      expect(error).toBe(sentinel);
    } finally { db.close(); }
  }
});

test('unwrappable statements/iterators remain usable, as does an unwrappable connection', () => {
  const frozen = Object.freeze({ get: () => 107 });
  const db = new Database(':memory:');
  (db as any).prepare = () => frozen;
  watchStatements(db, 'frozen');
  try { expect(db.prepare('unused').get()).toBe(107); } finally { db.close(); }
  const second = new Database(':memory:');
  const statement = second.query('SELECT 107 n');
  const iterator = Object.freeze({ next: () => ({ value: { n: 107 }, done: false }) });
  (statement as any).iterate = () => iterator;
  (second as any).prepare = () => statement;
  watchStatements(second, 'frozen-iterator');
  try { expect(second.prepare('unused').iterate().next()).toEqual({ value: { n: 107 }, done: false }); }
  finally { second.close(); }
  const closed = new Database(':memory:');
  Object.freeze(closed);
  expect(watchStatements(closed, 'frozen-db')).toBe(closed);
  expect(closed.query('SELECT 1 n').get()).toEqual({ n: 1 });
  closed.close();
});

test('default writer is always-on, one JSON line, size-capped and ignores filesystem failure', () => {
  const path = join(SAMS_LOG_ROOT, 'sams-slow-statements.log');
  samsDebug.configure({ debug: false, debug_verbose: false });
  let time = 0;
  const db = watchStatements(new Database(':memory:'), 'disk-log', { now: () => time += 1_001 });
  try {
    db.query('SELECT ? n').get('private-binding');
    expect(existsSync(path)).toBeTrue();
    const line = JSON.parse(readFileSync(path, 'utf8').trim().split('\n').at(-1)!);
    expect(line).toMatchObject({ label: 'disk-log', method: 'get', rows: 1, sql: 'SELECT ? n', durationMs: 1_001 });
    expect(line.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(readFileSync(path, 'utf8')).not.toContain('private-binding');
    writeFileSync(path, 'x'.repeat(1_048_576));
    db.query('SELECT 1').get();
    expect(existsSync(`${path}.1`)).toBeTrue();
    expect(readFileSync(path, 'utf8').length).toBeLessThan(2_000);
    // Rotation failure must not suppress all future records or make the cap unbounded.
    unlinkSync(`${path}.1`);
    mkdirSync(`${path}.1`);
    writeFileSync(join(`${path}.1`, 'block'), 'test-owned blocker');
    writeFileSync(path, 'x'.repeat(1_048_576));
    db.query('SELECT 2 n').get();
    const truncated = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(truncated[0]).toMatchObject({ event: 'slow_statement_log_truncated', reason: 'rotation_failed' });
    expect(truncated[1]).toMatchObject({ sql: 'SELECT 2 n', rows: 1 });
    expect(readFileSync(path, 'utf8').length).toBeLessThan(2_000);
    unlinkSync(join(`${path}.1`, 'block')); rmdirSync(`${path}.1`);
    unlinkSync(path);
    mkdirSync(path); // Real writer failure (EISDIR), not a substituted callback.
    try { expect(db.query('SELECT 1 n').get()).toEqual({ n: 1 }); }
    finally { rmdirSync(path); }
  } finally { db.close(); }
});

test('real project/federation/v2 openers send slow executions to the default always-on writer', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cp107-watched-openers-'));
  mkdirSync(join(directory, '.state'));
  const path = join(directory, '.state', 'sams.db'), hostPath = join(directory, 'opencode-v2.db');
  const setup = v2Database(hostPath); setup.close(); // existing SAMS-side native schema fixture
  const handles: Database[] = [];
  const originalNow = performance.now;
  let time = 0;
  try {
    performance.now = () => time += 1_001;
    const writer = openDatabase(path); handles.push(writer);
    for (const open of [openReadonly, openInternal, openExistingDatabase]) handles.push(open(path));
    handles.push(new FinalizingDatabase(path), openFederation(directory), openFederationReadonly(directory), openSessionDatabase(hostPath));
    for (const db of handles) db.query('SELECT 107 n').get();
  } finally {
    performance.now = originalNow;
    for (const db of handles.reverse()) db.close();
  }
  const records: StatementTiming[] = readFileSync(join(SAMS_LOG_ROOT, 'sams-slow-statements.log'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const labels = records.filter(row => row.sql === 'SELECT 107 n').map(row => row.label.split(':')[0]);
  expect(labels.sort()).toEqual(['project-write', 'project-read', 'project-internal', 'project-existing',
    'project-target', 'federation-write', 'federation-read', 'opencode-v2-read'].sort());
  expect(records.find(row => row.label.startsWith('project-write:'))!.database).toBe('sams.db');
  expect(records.find(row => row.label.startsWith('project-write:'))!.project).toBe(directory.split(/[\\/]/).at(-1));
  expect(records.find(row => row.label === 'opencode-v2-read')!.database).toBe('opencode-v2.db');
});
