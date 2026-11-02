/** CP-086 owner C8, F1 (relay 2026-11-02T01-54): once a consumer is on the 8B, every switched session message and state
 * write nudges the recovery runtime. A nudge-triggered run must not count or sweep whole families (a statement over every
 * source row, growing with history); it examines only rows changed since the last full count. Full counts and sweeps
 * stay at open (startup) and the other non-nudge triggers.
 *
 * Instrument: every statement the database runs during the nudge-triggered run, by SQL text. A whole-family read is a
 * statement over the session family's population (its currentRowidsSql) not limited to a row list (json_each); both
 * familyPendingCount and the drain's cursor sweep are such reads. Calibration: the startup run must show them (positive);
 * the own-row drain's row-listed form must not count as one (confusable negative). Against 30b6660e the nudge tests
 * fail: its nudge resumes as 'maintenance' and runs the full count and the wrap-around sweep.
 * Author: Associate-Opus (CP-108 C8 F1, ses_e64abff4affehyTp0fbEKswo0F) 2026-11-02 */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { nudgeDrains } from '../../src/write/embedding-route.js';
import { seedSession, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, longText, migratedDb, resolverFor, set8b, type FakeProvider } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const POPULATION = 'FROM session_message_embeddings WHERE session_id IN (SELECT d.session_id FROM session_index_directories';
const norm = (sql: string) => sql.replace(/\s+/g, ' ');
const wholeFamily = (sql: string) => norm(sql).includes(POPULATION) && !sql.includes('json_each');

/** Records the SQL of every statement run on `db` while `on` (statements prepared through query/prepare). */
function recorder(db: Database) {
  const rec = { on: false, sqls: [] as string[] };
  const wrapped = new WeakSet<object>();
  const wrap = (stmt: Record<string, unknown>, sql: string) => {
    if (wrapped.has(stmt)) return stmt;
    wrapped.add(stmt);
    for (const m of ['all', 'get', 'run', 'values', 'iterate']) {
      const o = stmt[m] as ((...a: unknown[]) => unknown) | undefined;
      if (typeof o === 'function') stmt[m] = (...a: unknown[]) => { if (rec.on) rec.sqls.push(sql); return o.apply(stmt, a); };
    }
    return stmt;
  };
  const q = db.query.bind(db), p = db.prepare.bind(db);
  (db as unknown as Record<string, unknown>).query = (sql: string) => wrap(q(sql) as never, sql);
  (db as unknown as Record<string, unknown>).prepare = (sql: string, ...x: unknown[]) => wrap((p as (...a: unknown[]) => unknown)(sql, ...x) as never, sql);
  return rec;
}

const LEAD = () => set8b('sessions').lead;
const has8b = (db: Database, table: string, id: number) => !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id);

/** Sessions (and optionally state) on the 8B with `rows` current session rows; nomic caught up; a bound runtime. */
async function fixture(rows: number, label: string, opts: { state?: boolean; eight?: FakeProvider } = {}) {
  const path = join(createIsolatedTestDir(`cp108-nudge-${label}`), 'sams.db');
  const db = migratedDb(path);
  arrange(db, 'sessions', 'active');
  if (opts.state) arrange(db, 'state', 'active');
  for (let i = 0; i < rows; i++) seedSession(db, `session row ${i} of the history`, i, `ses_hist_${i % 7}`);
  const eight = opts.eight ?? fake8b();
  await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight) });
  // Nomic's own session drain, as the runner's pending-only leg would do it: rows queued pending become complete.
  const nomicSessions = () => db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE embedding_status='pending'").run().changes;
  nomicSessions();
  db.query("UPDATE state_entries SET embedding_status='complete' WHERE embedding_status='pending'").run();
  const abort = new AbortController();
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: `cp108-nudge-${label}`, provider: new WriterProvider(), vecAvailable: true,
    signal: abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => nomicSessions() } as never, spaceResolver: resolverFor(eight) });
  const rec = recorder(db);
  const idle = async () => { for (let i = 0; i < 3; i++) { await Bun.sleep(5); await runtime.whenIdle(); } };
  const close = () => { runtime.dispose(); abort.abort(); db.close(); };
  return { db, eight, runtime, rec, idle, close };
}

/** Run `act`, then whatever it nudged, to idle; the statements run meanwhile. */
async function during(f: Awaited<ReturnType<typeof fixture>>, act: () => void | Promise<void>): Promise<string[]> {
  f.rec.sqls = []; f.rec.on = true;
  await act();
  await f.idle();
  f.rec.on = false;
  return f.rec.sqls;
}

describe('CP-086 owner C8 F1: a nudge examines only changed rows', () => {
  test('instrument calibration: the startup run reads whole families; a row-listed drain does not', async () => {
    const f = await fixture(40, 'calib');
    try {
      const startup = await during(f, () => { void f.runtime.resume('startup'); });
      expect(startup.filter(wholeFamily).length).toBeGreaterThan(0); // the open's full count (and sweep)
      const id = seedSession(f.db, 'a row the own-row drain embeds', 40, 'ses_new');
      const own = await during(f, () => drainSpaceFamilies(f.db, f.eight, { owner: 'own', resolver: resolverFor(f.eight), consumers: ['sessions'],
        onlyActive: true, rowIds: [id] }).then(() => undefined));
      expect(has8b(f.db, LEAD(), id)).toBe(true);
      expect(own.some(sql => norm(sql).includes(POPULATION))).toBe(true); // the confusable form: the population, row-listed
      expect(own.filter(wholeFamily)).toEqual([]);
    } finally { f.close(); }
  });

  test('a nudge after a new message: no whole-family read; the new row is drained; same statements at N and 2N rows', async () => {
    const counts: number[] = [];
    for (const n of [150, 300]) {
      const f = await fixture(n, `scale-${n}`);
      try {
        await during(f, () => { void f.runtime.resume('startup'); });
        // Warm one nudge so both sizes compare steady-state statement sequences.
        seedSession(f.db, 'warm-up message', n, 'ses_live');
        await during(f, () => nudgeDrains(f.db));
        const id = seedSession(f.db, 'the measured live message', n + 1, 'ses_live');
        const sqls = await during(f, () => nudgeDrains(f.db));
        expect(has8b(f.db, LEAD(), id)).toBe(true); // positive control: the incremental check found and drained it
        expect(sqls.filter(wholeFamily)).toEqual([]);
        counts.push(sqls.length);
      } finally { f.close(); }
    }
    expect(counts[1]).toBe(counts[0]);
  });

  test('changed, re-queued and deleted rows reach the nudge; nothing else is examined', async () => {
    const f = await fixture(60, 'changes');
    try {
      await during(f, () => { void f.runtime.resume('startup'); });
      const lead = LEAD();
      // A text change: the content trigger removes the 8B provenance; the nudge re-embeds the current text.
      const changed = 7;
      f.db.query("UPDATE session_content_fts SET content='a changed text for row seven' WHERE rowid=?").run(changed);
      f.db.query("UPDATE session_message_embeddings SET content_hash='changed' WHERE id=?").run(changed);
      expect(has8b(f.db, lead, changed)).toBe(false);
      let sqls = await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, lead, changed)).toBe(true);
      expect(sqls.filter(wholeFamily)).toEqual([]);
      // The sessions family's pending-status invalidation (nomic re-queued the row): the same.
      const requeued = 11;
      f.db.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(requeued);
      expect(has8b(f.db, lead, requeued)).toBe(false);
      sqls = await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, lead, requeued)).toBe(true);
      expect(sqls.filter(wholeFamily)).toEqual([]);
      // A delete: nothing to embed, nothing fails.
      f.db.query('DELETE FROM session_message_embeddings WHERE id=?').run(13);
      const before = f.eight.calls.length;
      sqls = await during(f, () => nudgeDrains(f.db));
      expect(f.eight.calls.length).toBe(before);
      expect(sqls.filter(wholeFamily)).toEqual([]);
    } finally { f.close(); }
  });

  test('a switched state write: the lead and the long entry\'s piece set drain through the nudge', async () => {
    const f = await fixture(20, 'state', { state: true });
    try {
      await during(f, () => { void f.runtime.resume('startup'); });
      const state = set8b('state');
      const id = addEntry(f.db, longText('a long switched state write'));
      f.db.query("UPDATE state_entries SET embedding_status='complete' WHERE id=?").run(id);
      const sqls = await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, state.lead, id)).toBe(true);
      expect(f.db.query(`SELECT n FROM ${state.pieces} WHERE entry_id=?`).get(id)).not.toBeNull();
      expect(sqls.filter(wholeFamily)).toEqual([]);
      expect(sqls.filter(sql => norm(sql).includes('FROM state_entries s WHERE s.type IN') && !sql.includes('json_each'))).toEqual([]);
    } finally { f.close(); }
  });

  test('a failed row retries through the nudge once due, without a full count', async () => {
    const eight = fake8b();
    const f = await fixture(30, 'retry', { eight });
    try {
      await during(f, () => { void f.runtime.resume('startup'); });
      const id = seedSession(f.db, 'FAILME once', 30, 'ses_live');
      eight.failText = t => t.includes('FAILME');
      await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, LEAD(), id)).toBe(false);
      expect(f.db.query("SELECT state FROM vector_family_work WHERE vec_table=? AND vec_rowid=?").get(LEAD(), id)).toEqual({ state: 'waiting' });
      eight.failText = () => false;
      f.db.query('UPDATE vector_family_work SET retry_after=0 WHERE vec_table=? AND vec_rowid=?').run(LEAD(), id); // now due
      const sqls = await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, LEAD(), id)).toBe(true);
      expect(sqls.filter(wholeFamily)).toEqual([]);
    } finally { f.close(); }
  });

  test('what the log cannot show counts fully: a schema change, a lost mark, a consumer role change', async () => {
    const f = await fixture(30, 'fallback');
    try {
      await during(f, () => { void f.runtime.resume('startup'); });
      f.db.exec('CREATE INDEX c8f1_probe ON session_message_embeddings(role)'); // DDL: schema_version changes
      expect((await during(f, () => nudgeDrains(f.db))).filter(wholeFamily).length).toBeGreaterThan(0);
      expect((await during(f, () => nudgeDrains(f.db))).filter(wholeFamily)).toEqual([]); // the full count took a new mark
      f.db.exec('DELETE FROM vector_coverage_log'); // the mark's entry is gone
      expect((await during(f, () => nudgeDrains(f.db))).filter(wholeFamily).length).toBeGreaterThan(0);
      f.db.query("UPDATE vector_consumers SET generation=generation+1 WHERE consumer='sessions'").run();
      expect((await during(f, () => nudgeDrains(f.db))).filter(wholeFamily).length).toBeGreaterThan(0);
    } finally { f.close(); }
  });

  test('a non-nudge resume that coalesces into a nudge run still gets its full count', async () => {
    const eight = fake8b();
    const f = await fixture(30, 'coalesce', { eight });
    try {
      await during(f, () => { void f.runtime.resume('startup'); });
      let release!: () => void, entered = false;
      const gate = new Promise<void>(r => { release = r; });
      const inner = eight.embedDocumentBatchAttributed!.bind(eight);
      eight.embedDocumentBatchAttributed = async (texts: string[]) => { if (texts.some(t => t.includes('HOLD'))) { entered = true; await gate; } return inner(texts); };
      seedSession(f.db, 'HOLD this message', 30, 'ses_live');
      const sqls = await during(f, async () => {
        nudgeDrains(f.db);
        for (let i = 0; i < 200 && !entered; i++) await Bun.sleep(5);
        expect(entered).toBe(true);
        void f.runtime.resume('recovery'); // coalesces into the running nudge run
        release();
      });
      expect(sqls.filter(wholeFamily).length).toBeGreaterThan(0);
    } finally { f.close(); }
  });
});
