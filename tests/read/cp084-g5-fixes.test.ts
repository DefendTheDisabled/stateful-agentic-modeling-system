/** CP-stm-084 G-5 follow-up: observe effects/resources, not just method calls. */
import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import { executeSamsSQL } from '../../src/read/tools.js';
import { supersedeEntry, updateEntry } from '../../src/write/tools.js';
import { openFederationReadonly, openRegisteredReadDb, resolveRegisteredReadProject } from '../../src/core/federation.js';
import { fixture, seed, body, snapshot, tools, ctx, UUID, OTHER, federationFixture, longContent } from '../fixtures/cp084.js';

let db: Database;
beforeEach(() => { db = fixture().db; });
afterEach(() => { db.close(); Bun.gc(true); });

function renameAndRestore(path: string): void {
  renameSync(path, `${path}.moved`);
  renameSync(`${path}.moved`, path);
}

function seedReadRows(target: Database, count: number): void {
  target.exec('BEGIN');
  try {
    for (let n = 1; n <= count; n++) {
      seed(target, n, { entry_id: `${OTHER}:${n}`, content: `Resource probe ${n}`, estimated_tokens: 5 });
    }
    target.exec('COMMIT');
  } catch (error) { target.exec('ROLLBACK'); throw error; }
}

for (const count of [3, 1005]) {
  test(`[CHANGE G5 M-1] remote SQL ${count > 1000 ? 'cut off at 1000 rows' : 'complete read'} releases the actual file before return`, () => {
    const fed = federationFixture(), remote = fed.project('other', OTHER);
    try {
      seedReadRows(remote.db, count);
      remote.db.close(); Bun.gc(true);
      // Positive control: the test's own setup has no handle preventing this operation.
      expect(() => renameAndRestore(remote.dbPath)).not.toThrow();
      const result = executeSamsSQL(db, db, { project: 'other', query: 'SELECT entry_id FROM state_entries ORDER BY id' }, undefined, fed.fed);
      expect(result.row_count).toBe(Math.min(count, 1000));
      expect(result.truncated).toBe(count > 1000 ? true : undefined);
      // No GC between the SAMS read and this observation: a zombie close must fail it.
      expect(() => renameAndRestore(remote.dbPath)).not.toThrow();
    } finally {
      Bun.gc(true); // Only after the observation, including when the old implementation fails.
      remote.db.close(); fed.close();
    }
  });
}

for (const failure of ['prepare', 'bind'] as const) {
  test(`[${failure === 'prepare' ? 'PRESERVE' : 'CHANGE'} G5 M-1] remote SQL ${failure} failure releases the actual file before throwing`, () => {
    const fed = federationFixture(), remote = fed.project('other', OTHER);
    try {
      seedReadRows(remote.db, 1); remote.db.close(); Bun.gc(true);
      expect(() => renameAndRestore(remote.dbPath)).not.toThrow();
      let caught: unknown;
      try {
        executeSamsSQL(db, db, { project: 'other', query: failure === 'prepare'
          ? 'SELECT missing_column FROM state_entries'
          : 'SELECT entry_id FROM state_entries WHERE entry_id = ? AND type = ?',
          params: failure === 'prepare' ? [] : [`${OTHER}:1`] }, undefined, fed.fed);
      } catch (error) { caught = error; }
      expect(() => renameAndRestore(remote.dbPath)).not.toThrow();
      expect(caught).toMatchObject({ name: 'SqlExecutionError' });
    } finally {
      Bun.gc(true); remote.db.close(); fed.close();
    }
  });
}

for (const target of ['project', 'federation'] as const) {
  test(`[CHANGE G5 M-1] truncated ${target} read finalizes its statement and releases the WAL snapshot`, () => {
    const fed = federationFixture();
    let writer: Database, read: Database | undefined;
    let remote: ReturnType<typeof fed.project> | undefined;
    try {
      if (target === 'project') {
        remote = fed.project('other', OTHER);
        writer = remote.db;
        writer.exec('PRAGMA journal_mode = WAL');
        seedReadRows(writer, 1005);
        read = openRegisteredReadDb(resolveRegisteredReadProject(fed.fed, OTHER));
      } else {
        writer = fed.fed;
        writer.exec('PRAGMA journal_mode = WAL');
        writer.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1005)
          INSERT INTO projects(id,name,path) SELECT 'wal-'||n, 'wal-'||n, 'C:/fixture-'||n FROM seq`);
        read = openFederationReadonly(fed.root);
      }
      writer.exec('PRAGMA busy_timeout = 0');
      const checkpoint = () => writer.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy;
      expect(checkpoint()).toBe(0);
      const result = target === 'project'
        ? executeSamsSQL(writer, read, { query: 'SELECT entry_id FROM state_entries ORDER BY id' })
        : executeSamsSQL(db, db, { target: 'federation', query: 'SELECT id FROM projects ORDER BY id' }, undefined, writer, read);
      expect(result.row_count).toBe(1000); expect(result.truncated).toBe(true);
      if (target === 'project') writer.run("UPDATE project_meta SET value=value||'-changed' WHERE key='project_name'");
      else writer.run("INSERT INTO project_groups(name) VALUES ('after-read')");
      expect(checkpoint()).toBe(0); // A still-live truncated iterator returns busy=1 here.
    } finally {
      read?.close(); remote?.db.close(); fed.close(); Bun.gc(true);
    }
  });
}

test('[PRESERVE K-2] truncated cross-project read releases its WAL snapshot before return', () => {
  const fed = federationFixture(), remote = fed.project('other', OTHER), writer = remote.db;
  try {
    writer.exec('PRAGMA journal_mode = WAL');
    seedReadRows(writer, 1005);
    writer.exec('PRAGMA busy_timeout = 0');
    const checkpoint = () => writer.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy;
    expect(checkpoint()).toBe(0); // Positive control: setup itself does not pin a read snapshot.
    const result = executeSamsSQL(db, db, {
      project: OTHER, query: 'SELECT entry_id FROM state_entries ORDER BY id',
    }, undefined, fed.fed);
    expect(result.row_count).toBe(1000); expect(result.truncated).toBe(true);
    writer.run("UPDATE project_meta SET value=value||'-changed' WHERE key='project_name'");
    // No rename and no post-read GC: a zombie remote reader makes this busy on any platform.
    expect(checkpoint()).toBe(0);
  } finally { remote.db.close(); fed.close(); Bun.gc(true); }
});

test('[CHANGE K-4] a post-COMMIT supersede readback fault is not replaced by an impossible rollback', async () => {
  const id = seed(db, 1), fault = new Error('fixture post-COMMIT readback fault');
  const originalQuery = db.query.bind(db), originalExec = db.exec.bind(db), statements: string[] = [];
  const query = spyOn(db, 'query').mockImplementation(((sql: string, ...args: any[]) => {
    if (!db.inTransaction && sql.trim() === 'SELECT invalid_at FROM state_entries WHERE id = ?') throw fault;
    return (originalQuery as any)(sql, ...args);
  }) as any);
  const exec = spyOn(db, 'exec').mockImplementation(((sql: string) => {
    statements.push(sql); return originalExec(sql);
  }) as any);
  let thrown: unknown;
  try {
    await supersedeEntry(db, { entry_id: id, new_content: `${longContent} committed`, reason: 'Readback fault boundary' }, null);
  } catch (error) { thrown = error; }
  finally { query.mockRestore(); exec.mockRestore(); }
  expect(body(db, id).invalid_at).not.toBeNull();
  expect(db.query('SELECT entry_id FROM state_entries WHERE supersedes_id = ?').all(body(db, id).id)).toHaveLength(1);
  expect(thrown).toBe(fault);
  expect(statements.filter(sql => sql === 'ROLLBACK')).toEqual([]);
});
test('[PRESERVE K-4] a pre-COMMIT supersede fault still rolls back and preserves its original error', async () => {
  const id = seed(db, 1), before = snapshot(db), fault = new Error('fixture pre-COMMIT counter fault');
  const originalExec = db.exec.bind(db), statements: string[] = [];
  const exec = spyOn(db, 'exec').mockImplementation(((sql: string) => {
    statements.push(sql);
    if (sql.includes("WHERE key = 'backup_change_counter'")) throw fault;
    return originalExec(sql);
  }) as any);
  let thrown: unknown;
  try {
    await supersedeEntry(db, { entry_id: id, new_content: `${longContent} rollback`, reason: 'Write fault boundary' }, null);
  } catch (error) { thrown = error; }
  finally { exec.mockRestore(); }
  expect(snapshot(db)).toBe(before); expect(thrown).toBe(fault);
  expect(statements.filter(sql => sql === 'ROLLBACK')).toEqual(['ROLLBACK']);
});

for (const field of ['tags', 'triggers'] as const) {
  for (const malformed of ['legacy,not-json', '{"not":"an array"}', '[1]']) {
    test(`[CHANGE G5 S-1] supersede refuses malformed inherited ${field} ${JSON.stringify(malformed)} before any write`, async () => {
      const id = seed(db, 1, { [field]: malformed }), before = snapshot(db);
      let failure: unknown;
      try { await supersedeEntry(db, { entry_id: id, new_content: `${longContent} revised`, reason: 'validated replacement' }, null); }
      catch (error) { failure = error; }
      // Assert effects first: the old code can throw AFTER having committed the replacement.
      expect(snapshot(db)).toBe(before);
      expect(failure).toMatchObject({ name: 'ValidationError', field });
      expect((failure as Error).message).toContain(`supply ${field} explicitly`);
    });
  }
  test(`[PRESERVE G5 S-1] explicit ${field} replaces malformed inherited data rather than parsing an unused value`, async () => {
    const id = seed(db, 1, { [field]: 'legacy,not-json' });
    const result = await supersedeEntry(db, { entry_id: id, new_content: `${longContent} revised`, reason: 'replace invalid inherited value', [field]: ['corrected'] }, null);
    expect(result.successor_metadata).toBeDefined();
    expect(result.successor_metadata![field]).toEqual({ value: ['corrected'], source: 'explicit' });
    expect(JSON.parse(body(db, result.new_entry_id)[field])).toEqual(['corrected']);
    expect(body(db, id).invalid_at).not.toBeNull();
  });
}

for (const mode of ['read', 'write'] as const) {
  test(`[CHANGE G5 S-2] ordinary SQL ${mode} bind-arity mistakes return SQL_ERROR without side effects`, async () => {
    seed(db, 1);
    const sessionManager = { getOrCreateSession() { return { context: { session_id: ctx.sessionID, agent_name: ctx.agent, session_index: 25 } }; } };
    const registered = tools(db, { sessionManager }), before = snapshot(db);
    const input = mode === 'read'
      ? { query: 'SELECT entry_id FROM state_entries WHERE entry_id = ? AND type = ?', params: [`${UUID}:1`] }
      // CP-stm-126: session_agents left ordinary write mode; delegation_events UPDATE keeps an allowed write path.
      : { mode, query: 'UPDATE delegation_events SET quality_label = ? WHERE id = ?', params: ['x'], write_tables: ['delegation_events'] };
    let returned: string | undefined, thrown: unknown;
    try { returned = await registered.sams_sql.execute(input, ctx); } catch (error) { thrown = error; }
    expect(thrown).toBeUndefined(); // Native bind failure must be returned, not escape the tool.
    const response = JSON.parse(returned!);
    expect(response.code).toBe('SQL_ERROR');
    expect(response.error).toContain('SQLite query expected 2 values, received 1');
    expect(snapshot(db)).toBe(before);
  });
}

test('[CHANGE G5 S-3] a valid supplied summary displaced by a short content edit is reported truthfully', async () => {
  const id = seed(db, 1);
  const content = 'A short replacement state with a clear qualification: it applies only to the fixture and is not evidence of a field deployment.';
  const summary = 'Fixture-only replacement state.';
  expect(summary.length).toBeGreaterThanOrEqual(10); expect(summary.length).toBeLessThan(content.length);
  const result = await updateEntry(db, { entry_id: id, version: 1, content, compact_summary: summary }, null);
  expect(result.fields_changed).toContain('content');
  expect(result.warnings ?? []).toContain('compact_summary not stored: the entry is short enough to be its own summary.');
  const row = body(db, id);
  expect(row.content).toBe(content); expect(row.compact_summary).toBe(content);
  expect(JSON.parse(row.metadata).compact_summary_source).toBe('content_passthrough');
});
