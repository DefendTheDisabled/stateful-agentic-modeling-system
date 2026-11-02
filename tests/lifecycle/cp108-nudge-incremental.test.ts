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
 *
 * Part 2 (owner terms 1-2): a nudge's nomic work is the logged pending rows, drained by the existing forms (sessions by
 * row id), and the nudge pass skips the files step and the currency job. A whole-table nomic read is one of
 * embeddingDrainWork's counts, the watcher's or the pending-only drain's claim over every pending row, or the job's
 * legacy-cohort query; the by-id claim (json_each) is the confusable negative. Non-nudge triggers keep both steps.
 * Author: Associate-Opus (CP-108 C8 F1, ses_e64abff4affehyTp0fbEKswo0F) 2026-11-02 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { loadExtensions } from '../../src/core/database.js';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { backfillFileEmbeddings, processFile } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, fileSourceState, readFileSourceReceipt } from '../../src/files/source-state.js';
import { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_CATEGORY_SUFFIXES } from '../../src/constants.js';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { createFamilyWorkTracker, drainSpaceFamilies, spaceFamilyWork, type SpaceProviderResolver } from '../../src/lifecycle/space-migration.js';
import { nudgeDrains } from '../../src/write/embedding-route.js';
import { embedPendingChunks } from '../../src/session/session-embeddings.js';
import { runVectorCurrencyJob, vectorCurrencyJobWork, VECTOR_JOB_CHECKPOINT_PREFIX } from '../../src/lifecycle/vector-currency.js';
import { legacySpaceForBinding, NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { createSpaceSwitchSupervisor, pinSpace, rollbackSpace, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { GPU_ATTR, seedReadyFiles, seedSession, unit, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, longText, migratedDb, resolverFor, set8b, type FakeProvider } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const POPULATION = 'FROM session_message_embeddings WHERE session_id IN (SELECT d.session_id FROM session_index_directories';
const norm = (sql: string) => sql.replace(/\s+/g, ' ');
const wholeFamily = (sql: string) => norm(sql).includes(POPULATION) && !sql.includes('json_each');
const NOMIC_WHOLE = [/FROM project_files WHERE embedding_status ?= ?'pending'/, /FROM session_message_embeddings WHERE embedding_status ?= ?'pending' AND session_id IN/,
  /SELECT DISTINCT p\.space_id FROM vector_provenance p/, /SELECT count\(\*\) AS n FROM state_entries WHERE embedding_status='pending'/];
const nomicWhole = (sql: string) => NOMIC_WHOLE.some(re => re.test(norm(sql))) && !sql.includes('json_each');
/** runVectorCurrencyJob's first read (retireResolvedCheckpoints): the job step ran. */
const JOB_STEP = 'SELECT key,value FROM project_meta WHERE key GLOB ?';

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
async function fixture(rows: number, label: string, opts: { state?: boolean; eight?: FakeProvider; wrap?: (db: Database) => Database } = {}) {
  const path = join(createIsolatedTestDir(`cp108-nudge-${label}`), 'sams.db');
  const db = migratedDb(path);
  arrange(db, 'sessions', 'active');
  if (opts.state) arrange(db, 'state', 'active');
  for (let i = 0; i < rows; i++) seedSession(db, `session row ${i} of the history`, i, `ses_hist_${i % 7}`);
  const eight = opts.eight ?? fake8b();
  await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight) });
  // Nomic's own session drain, as the runner's pending-only leg would do it: rows queued pending become complete.
  const calls = { runner: 0, watcher: 0 };
  const nomicSessions = () => db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE embedding_status='pending'").run().changes;
  nomicSessions();
  db.query("UPDATE state_entries SET embedding_status='complete' WHERE embedding_status='pending'").run();
  const abort = new AbortController();
  const nomic = new WriterProvider();
  const runtime = createEmbeddingRecoveryRuntime({ db: opts.wrap ? opts.wrap(db) : db, dbPath: path, owner: `cp108-nudge-${label}`, provider: nomic, vecAvailable: true,
    signal: abort.signal, watcher: () => ({ resumePendingEmbeddings: async () => { calls.watcher++; return 0; } }) as never,
    sessionRunner: { resumePending: async () => { calls.runner++; return nomicSessions(); } } as never, spaceResolver: resolverFor(eight) });
  const rec = recorder(db);
  const idle = async () => { for (let i = 0; i < 3; i++) { await Bun.sleep(5); await runtime.whenIdle(); } };
  const close = () => { runtime.dispose(); abort.abort(); db.close(); };
  return { db, eight, nomic, runtime, rec, idle, close, calls };
}
const status = (db: Database, table: 'session_message_embeddings' | 'state_entries', id: number) =>
  db.query<{ s: string }, [number]>(`SELECT embedding_status AS s FROM ${table} WHERE id=?`).get(id)?.s;

/** Run `act`, then whatever it nudged, to idle; the statements run meanwhile. */
async function during(f: { rec: ReturnType<typeof recorder>; idle: () => Promise<void> }, act: () => void | Promise<void>): Promise<string[]> {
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
        expect(status(f.db, 'session_message_embeddings', id)).toBe('pending');
        const runner = f.calls.runner;
        const sqls = await during(f, () => nudgeDrains(f.db));
        expect(has8b(f.db, LEAD(), id)).toBe(true); // positive control: the incremental check found and drained it
        // Nomic (retained) caught up by row id, not through the pending-only runner.
        expect(status(f.db, 'session_message_embeddings', id)).toBe('complete');
        expect(has8b(f.db, 'vec_session_messages', id)).toBe(true);
        expect(f.calls.runner).toBe(runner);
        expect(sqls.filter(wholeFamily)).toEqual([]);
        expect(sqls.filter(nomicWhole)).toEqual([]);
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
      expect(status(f.db, 'state_entries', id)).toBe('pending'); // as storeStateInline leaves it for nomic
      const sqls = await during(f, () => nudgeDrains(f.db));
      expect(has8b(f.db, state.lead, id)).toBe(true);
      expect(f.db.query(`SELECT n FROM ${state.pieces} WHERE entry_id=?`).get(id)).not.toBeNull();
      expect(status(f.db, 'state_entries', id)).toBe('complete'); // nomic re-made through the state backfill
      expect(has8b(f.db, 'vec_state_entries', id)).toBe(true);
      expect(sqls.filter(wholeFamily)).toEqual([]);
      expect(sqls.filter(nomicWhole)).toEqual([]);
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

  test('non-nudge triggers run the files step and the currency job; a nudge pass runs neither', async () => {
    const f = await fixture(30, 'steps');
    try {
      seedSession(f.db, 'pending at open, so the startup run makes a pass', 31, 'ses_open');
      const startup = await during(f, () => { void f.runtime.resume('startup'); });
      expect(f.calls.watcher).toBeGreaterThan(0);
      expect(startup).toContain(JOB_STEP);
      expect(startup.filter(nomicWhole).length).toBeGreaterThan(0); // calibration: the full pass's nomic counts are seen
      // A nudge with work (so the pass runs): neither step, no whole-table nomic read.
      const before = f.calls.watcher;
      seedSession(f.db, 'a message for the nudge pass', 30, 'ses_live');
      const nudge = await during(f, () => nudgeDrains(f.db));
      expect(f.calls.watcher).toBe(before);
      expect(nudge).not.toContain(JOB_STEP);
      expect(nudge.filter(nomicWhole)).toEqual([]);
      // A nudge with nothing to do: no pass, and no job either.
      const idle = await during(f, () => nudgeDrains(f.db));
      expect(idle).not.toContain(JOB_STEP);
      expect(idle.filter(nomicWhole)).toEqual([]);
      // Maintenance (and recovery, due) still run both.
      seedSession(f.db, 'pending at maintenance', 32, 'ses_maint');
      const maintenance = await during(f, () => { void f.runtime.resume('maintenance'); });
      expect(f.calls.watcher).toBeGreaterThan(before);
      expect(maintenance).toContain(JOB_STEP);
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

  // GPT audit F1 (relay 2026-11-02T03-55): the nudge's nomic session drain carries the runtime's cancellation. A disposal
  // while it is in inference, or while it waits for the drain mutex, makes no further database call (the runtime's
  // connection is closed right after disposal). Live control: the same nudge, not disposed, completes the row.
  test('disposal during a nudge\'s nomic drain (inference or mutex wait) reaches no database; the live control completes', async () => {
    for (const mode of ['live', 'inference', 'mutex'] as const) {
      let late = 0, guard = false;
      const f = await fixture(20, `dispose-${mode}`, { wrap: db => new Proxy(db, { get(target, prop) {
        const x = Reflect.get(target, prop, target);
        if (typeof x !== 'function') return x;
        return (...a: unknown[]) => { if (guard) { late++; throw new Error(`late DB call ${String(prop)}`); } return x.apply(target, a); };
      } }) });
      let entered!: () => void, release!: () => void;
      const arrived = new Promise<void>(r => { entered = r; });
      const gate = new Promise<void>(r => { release = r; });
      const hold = (texts: string[]) => texts.some(t => t.includes('HOLD')) ? (entered(), gate) : undefined;
      try {
        await during(f, () => { void f.runtime.resume('startup'); });
        let holder: Promise<number> | null = null;
        if (mode === 'mutex') {
          // Another drain holds the per-process mutex in its inference; the nudge's drain waits behind it.
          const held = seedSession(f.db, 'HOLD the mutex', 20, 'ses_other');
          const other = new WriterProvider(); other.beforeReturn = hold;
          holder = embedPendingChunks(f.db, other, 1, undefined, { rowIds: [held] });
        }
        const id = seedSession(f.db, mode === 'mutex' ? 'the waiting message' : 'HOLD the nudge', 21, 'ses_dispose');
        if (mode !== 'mutex') f.nomic.beforeReturn = hold;
        const run = f.runtime.resume('nudge');
        await Promise.race([arrived, Bun.sleep(5000).then(() => { throw new Error('inference not reached'); })]);
        if (mode === 'mutex') await Bun.sleep(100); // the nudge reaches the mutex wait
        if (mode !== 'live') { f.runtime.dispose(); guard = true; }
        release(); await run; await holder;
        expect(late).toBe(0);
        if (mode === 'live') expect(status(f.db, 'session_message_embeddings', id)).toBe('complete');
        else expect(status(f.db, 'session_message_embeddings', id)).not.toBe('complete');
      } finally { release(); guard = false; f.close(); }
    }
  });

  // GPT audit F2: a full count that throws takes no mark, so the pending rows it did not count are not hidden from later
  // nudges. Injected: one read error in the open's session-family count. Control: the recovered count's mark is used.
  test('a full count that fails leaves no mark: the next nudge counts fully and drains the existing pending row', async () => {
    const COUNT = 'SELECT count(*) AS n FROM (SELECT id AS rowid FROM session_message_embeddings';
    let fail = false;
    const f = await fixture(20, 'failed-count', { wrap: db => new Proxy(db, { get(target, prop) {
      const x = Reflect.get(target, prop, target);
      if (prop !== 'query') return typeof x === 'function' ? x.bind(target) : x;
      return (sql: string) => {
        const stmt = target.query(sql);
        if (!sql.startsWith(COUNT)) return stmt;
        return new Proxy(stmt, { get(s, p) {
          const m = Reflect.get(s, p, s);
          if (p !== 'get') return typeof m === 'function' ? m.bind(s) : m;
          return (...a: unknown[]) => { if (fail) { fail = false; throw new Error('injected one-shot SQLITE_BUSY'); } return m.apply(s, a); };
        } });
      };
    } }) });
    try {
      // A row the 8B family lacks at open, nomic already current: only a full count finds it (no log entry after the mark).
      const id = seedSession(f.db, 'present before the failed full count', 20, 'ses_old');
      f.db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(id);
      fail = true;
      await during(f, () => { void f.runtime.resume('startup'); });
      expect(fail).toBe(false); // the error was injected
      expect(has8b(f.db, LEAD(), id)).toBe(false);
      const sqls = await during(f, () => f.runtime.resume('nudge').then(() => undefined));
      expect(sqls.filter(wholeFamily).length).toBeGreaterThan(0); // counted fully
      expect(has8b(f.db, LEAD(), id)).toBe(true);
      expect((await during(f, () => f.runtime.resume('nudge').then(() => undefined))).filter(wholeFamily)).toEqual([]);
    } finally { f.close(); }
  });

  // GPT audit F3, decided as the fifth accepted gap (space-migration.ts): a replaced message can re-arm a parked legacy
  // cohort; the nudge pass leaves that currency-job work, and the next full run rechecks the cohort. This pins the gap's
  // bound, not a behaviour change: it passes before and after the decision.
  test('a replaced message that re-arms a parked legacy cohort waits for the next full run, which rechecks it', async () => {
    const f = await fixture(0, 'cohort');
    const known = legacySpaceForBinding(GPU_ATTR.binding)!;
    const key = `${VECTOR_JOB_CHECKPOINT_PREFIX}vec_session_messages:${known.spaceId}`;
    const checkpoint = () => f.db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(key)?.value;
    try {
      const ids: number[] = [];
      for (let i = 0; i < 3; i++) {
        const id = seedSession(f.db, `old cohort row ${i}`, i, 'ses_legacy'); ids.push(id);
        f.db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(id);
        f.db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)').run(id, new Uint8Array(unit().buffer));
        f.db.query("INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,basis) VALUES ('vec_session_messages',?,?,?,'legacy')")
          .run(id, known.spaceId, GPU_ATTR.binding);
      }
      await drainSpaceFamilies(f.db, f.eight, { owner: 'fill', resolver: resolverFor(f.eight) });
      f.db.exec('DELETE FROM session_content_fts'); // the cohort's text is gone: the job parks it as not evaluable
      expect((await runVectorCurrencyJob(f.db, f.nomic, { yield: async () => {} })).checkpoints.length).toBe(1);
      await during(f, () => { void f.runtime.resume('startup'); });
      const parked = checkpoint();
      expect(parked).toBeDefined();
      // The message is replaced, as the real-time replacement branch does: old rows deleted, new rows inserted.
      f.db.query('DELETE FROM session_message_embeddings WHERE id=?').run(ids[0]);
      seedSession(f.db, 'replacement message text', 3, 'ses_legacy');
      expect(vectorCurrencyJobWork(f.db).eligible).toBe(1);
      const nudge = await during(f, () => f.runtime.resume('nudge').then(() => undefined));
      expect(nudge).not.toContain(JOB_STEP);
      expect(nudge.filter(nomicWhole)).toEqual([]);
      expect(vectorCurrencyJobWork(f.db).eligible).toBe(1); // deferred, still withheld
      expect(checkpoint()).toBe(parked);
      await during(f, () => { void f.runtime.resume('maintenance'); });
      expect(checkpoint()).not.toBe(parked); // the full run rechecked the changed cohort
    } finally { f.close(); }
  });

  // GPT audit F4: during a partial switch (sessions on the 8B, the state target filling), a target whose remaining row
  // waits for a future retry is not recounted by a nudge (familyCounts reads the whole population); a non-nudge run
  // recounts it, and once the retry falls due the nudge drains it, recounts and the commit switches state.
  test('a partial switch: a nudge does not recount a target waiting on a retry; the due retry still advances it', async () => {
    __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
    const path = join(createIsolatedTestDir('cp108-nudge-partial'), 'sams.db');
    const db = migratedDb(path);
    // The supervisor's clock (env.now): the retry falls due when the test moves it, not by wall time under load.
    let clock = Date.now();
    const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true,
      vecLoaded: true, backstopFederation: { kind: 'none' }, now: () => new Date(clock) };
    const eight = fake8b(), abort = new AbortController();
    const FAMILY_COUNTS = 'SELECT count(*) AS current, coalesce(sum(done),0) AS complete';
    const targetCounts = (sqls: string[]) => sqls.filter(sql => norm(sql).includes(FAMILY_COUNTS));
    let runtime: ReturnType<typeof createEmbeddingRecoveryRuntime> | null = null;
    try {
      for (let i = 0; i < 20; i++) seedSession(db, `session row ${i}`, i, `ses_hist_${i % 3}`);
      for (let i = 0; i < 5; i++) addEntry(db, `state row ${i}`);
      const waiting = addEntry(db, 'FAILME: the state row that waits for its retry');
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'sessions on the 8B', e, ['sessions']);
      await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight), consumers: ['sessions'] });
      expect((await createSpaceSwitchSupervisor(db, e, resolverFor(eight)).advance()).switched).toEqual(['sessions']);
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'state to the 8B', e, ['state']);
      eight.failText = t => t.includes('FAILME');
      await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight), consumers: ['state'] });
      const stateTarget = readVectorConsumer(db, 'state')!.target_table!;
      const due = Date.now() + 3_600_000;
      db.query('UPDATE vector_family_work SET retry_after=? WHERE vec_table=? AND vec_rowid=?').run(due, stateTarget, waiting);
      db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE embedding_status='pending'").run(); // nomic current
      db.query("UPDATE state_entries SET embedding_status='complete' WHERE embedding_status='pending'").run();
      const rec = recorder(db);
      const live = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: 'cp108-nudge-partial', provider: new WriterProvider(), vecAvailable: true,
        signal: abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: e, spaceResolver: resolverFor(eight) });
      runtime = live;
      const p = { rec, idle: async () => { for (let i = 0; i < 3; i++) { await Bun.sleep(5); await live.whenIdle(); } } };
      expect(targetCounts(await during(p, () => { void live.resume('startup'); })).length).toBeGreaterThan(0); // calibration
      expect(readVectorConsumer(db, 'state')!.target_table).toBe(stateTarget); // still filling
      const id = seedSession(db, 'a live message during the state fill', 20, 'ses_live');
      const nudge = await during(p, () => nudgeDrains(db));
      expect(has8b(db, LEAD(), id)).toBe(true); // the nudge drained the message
      expect(targetCounts(nudge)).toEqual([]);
      expect(nudge.filter(wholeFamily)).toEqual([]);
      expect(targetCounts(await during(p, () => { void live.resume('maintenance'); })).length).toBeGreaterThan(0); // non-nudge recounts
      // Positive control: the retry falls due (the clocks move past it: the supervisor's, and the drain's by moving the
      // row's time back); a nudge drains it, recounts, and the commit switches state.
      eight.failText = () => false;
      clock = due + 1;
      db.query('UPDATE vector_family_work SET retry_after=? WHERE vec_table=? AND vec_rowid=?').run(Date.now() - 1, stateTarget, waiting);
      const late = await during(p, () => nudgeDrains(db));
      expect(targetCounts(late).length).toBeGreaterThan(0);
      expect(readVectorConsumer(db, 'state')!.active_table).toBe(stateTarget);
    } finally { runtime?.dispose(); abort.abort(); db.close(); __setEmbeddingOplogSeamsForTests(null); }
  });

  /** Sessions on the 8B (so messages nudge), the given consumers pinned to the 8B as targets and filled; nomic current;
   * a runtime on the switch supervisor whose 8B realm serves while `serving()` holds. */
  async function partial(label: string, targets: ('state' | 'files')[], serving: () => boolean) {
    __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
    const path = join(createIsolatedTestDir(`cp108-nudge-${label}`), 'sams.db');
    const db = migratedDb(path);
    const clock = { now: Date.now() };
    const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true,
      vecLoaded: true, backstopFederation: { kind: 'none' }, now: () => new Date(clock.now) };
    const eight = fake8b(), abort = new AbortController();
    const resolver: SpaceProviderResolver = space => resolverFor(serving() ? eight : null)(space);
    for (let i = 0; i < 20; i++) seedSession(db, `session row ${i}`, i, `ses_hist_${i % 3}`);
    for (let i = 0; i < 5; i++) addEntry(db, `state row ${i}`);
    seedReadyFiles(db, ['FILEMARK one: a file for the files target.', 'FILEMARK two: another file.']);
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'sessions on the 8B', e, ['sessions']);
    await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight), consumers: ['sessions'] });
    expect((await createSpaceSwitchSupervisor(db, e, resolverFor(eight)).advance()).switched).toEqual(['sessions']);
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'targets to the 8B', e, targets);
    await drainSpaceFamilies(db, eight, { owner: 'fill', resolver: resolverFor(eight), consumers: targets });
    for (const t of ['session_message_embeddings', 'state_entries', 'project_files']) db.query(`UPDATE ${t} SET embedding_status='complete' WHERE embedding_status='pending'`).run();
    const rec = recorder(db);
    const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: `cp108-nudge-${label}`, provider: new WriterProvider(), vecAvailable: true,
      signal: abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: e, spaceResolver: resolver });
    const p = { rec, idle: async () => { for (let i = 0; i < 3; i++) { await Bun.sleep(5); await runtime.whenIdle(); } } };
    const close = () => { runtime.dispose(); abort.abort(); db.close(); __setEmbeddingOplogSeamsForTests(null); };
    return { db, e, clock, eight, runtime, p, close };
  }
  const FAMILY_COUNTS = 'SELECT count(*) AS current, coalesce(sum(done),0) AS complete';
  const familyCountReads = (sqls: string[]) => sqls.filter(sql => norm(sql).includes(FAMILY_COUNTS));

  // C8 F1 audit follow-up (owner, F4 residual): a target deferred because the file source is not ready or the realm is not
  // serving is not recounted by a nudge (familyCounts reads the whole population). Its ways out recount and advance: the
  // file source ready again (here by the manifest alone, with no receipt change) and the realm serving again.
  test('a deferred target is not recounted by a nudge; readiness and serving again recount it and it switches', async () => {
    for (const arm of ['files', 'realm'] as const) {
      let serving = true;
      const consumer = arm === 'files' ? 'files' : 'state';
      const f = await partial(`deferred-${arm}`, [consumer], () => serving);
      try {
        const target = readVectorConsumer(f.db, consumer)!.target_table!;
        // Deferral: an unclassified manifest error (readiness without a receipt change), or the realm stopping.
        const probe = f.db.query<{ id: number }, []>('SELECT min(id) AS id FROM project_file_manifest').get()!.id;
        if (arm === 'files') f.db.query("UPDATE project_file_manifest SET index_status='error', error_message='c8f1 probe' WHERE id=?").run(probe);
        else serving = false;
        expect(familyCountReads(await during(f.p, () => { void f.runtime.resume('startup'); })).length).toBeGreaterThan(0); // calibration
        expect(readVectorConsumer(f.db, consumer)!.check_result).toMatch(arm === 'files' ? /^deferred:file_source_/ : /^deferred:realm_not_serving/);
        seedSession(f.db, `a live message while the ${consumer} target is deferred`, 20, 'ses_live');
        expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db)))).toEqual([]);
        expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db)))).toEqual([]);
        expect(readVectorConsumer(f.db, consumer)!.target_table).toBe(target);
        // The way out: the next nudge recounts, and the target switches.
        if (arm === 'files') f.db.query("UPDATE project_file_manifest SET index_status='indexed', error_message=NULL WHERE id=?").run(probe);
        else serving = true;
        expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db))).length).toBeGreaterThan(0);
        expect(readVectorConsumer(f.db, consumer)!.active_table).toBe(target);
      } finally { f.close(); }
    }
  });

  // C8 F1 audit follow-up (owner): the catch-up path on its own. An active family with catching_up_since set, at the same
  // generation, is not recounted by an idle nudge; once its waiting retry falls due a nudge drains it, recounts, and the
  // note clears.
  test('an active family catching up is not recounted by an idle nudge; a due retry recounts it and clears the note', async () => {
    const f = await partial('catch-up', ['state'], () => true);
    try {
      expect((await createSpaceSwitchSupervisor(f.db, f.e, resolverFor(f.eight)).advance()).switched).toEqual(['state']);
      const lead = readVectorConsumer(f.db, 'state')!.active_table!;
      const waiting = addEntry(f.db, 'FAILME: the state row the active 8B family waits on');
      f.eight.failText = t => t.includes('FAILME');
      await drainSpaceFamilies(f.db, f.eight, { owner: 'fill', resolver: resolverFor(f.eight), consumers: ['state'], roles: ['active'] });
      expect(f.db.query('SELECT state FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').get(lead, waiting)).toEqual({ state: 'waiting' });
      // Rolled back and forward again (production commands): the 8B is active again with a row pending, so it catches up.
      rollbackSpace(f.db, 'back to nomic', f.e, ['state']);
      rollbackSpace(f.db, 'forward to the 8B', f.e, ['state']);
      expect(readVectorConsumer(f.db, 'state')).toMatchObject({ active_table: lead, catching_up_since: expect.any(String) });
      const due = Date.now() + 3_600_000;
      f.db.query('UPDATE vector_family_work SET retry_after=? WHERE vec_table=? AND vec_rowid=?').run(due, lead, waiting);
      f.db.query("UPDATE state_entries SET embedding_status='complete' WHERE embedding_status='pending'").run(); // nomic current
      expect(familyCountReads(await during(f.p, () => { void f.runtime.resume('startup'); })).length).toBeGreaterThan(0); // calibration
      expect(readVectorConsumer(f.db, 'state')!.catching_up_since).not.toBeNull();
      expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db)))).toEqual([]);
      expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db)))).toEqual([]);
      // Positive control: the retry falls due (the supervisor's clock, and the row's time for the drain).
      f.eight.failText = () => false;
      f.clock.now = due + 1;
      f.db.query('UPDATE vector_family_work SET retry_after=? WHERE vec_table=? AND vec_rowid=?').run(Date.now() - 1, lead, waiting);
      expect(familyCountReads(await during(f.p, () => nudgeDrains(f.db))).length).toBeGreaterThan(0);
      expect(has8b(f.db, lead, waiting)).toBe(true);
      expect(readVectorConsumer(f.db, 'state')!.catching_up_since).toBeNull();
    } finally { f.close(); }
  });

  // Found with the follow-up: file-source readiness the manifest decides alone (an unclassified error here) changes no
  // receipt, so it is not in the tracker's signature. A full count that found the source not ready counted no file work:
  // once it is ready the next nudge counts fully (A). File rows logged while it is not ready stay tracked and drain once
  // it is ready again (B), without a full count.
  test('file rows the source was not ready for reach the nudge once it is ready again, with no receipt change', async () => {
    const f = await partial('files-ready', ['files'], () => true);
    try {
      expect((await createSpaceSwitchSupervisor(f.db, f.e, resolverFor(f.eight)).advance()).switched).toEqual(['files']);
      const lead = readVectorConsumer(f.db, 'files')!.active_table!;
      const scope = new FileScope({ file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES, file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS,
        file_index_code_extensions: [] });
      const dir = createIsolatedTestDir('cp108-nudge-files-src');
      const addFile = (name: string, text: string) => { // the real producer, joining the ready receipt (no receipt write)
        writeFileSync(join(dir, name), text);
        const producer = attachFileProducer(f.db, scope);
        expect(processFile(f.db, dir, name, DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null, { scope, producer }).outcome).toBe('indexed');
        f.db.query("UPDATE project_files SET embedding_status='complete' WHERE embedding_status='pending'").run(); // nomic current
        return f.db.query<{ id: number }, [string]>('SELECT f.id FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id WHERE m.file_path=?').get(name)!.id;
      };
      const probe = f.db.query<{ id: number }, []>('SELECT min(id) AS id FROM project_file_manifest').get()!.id;
      const ready = (yes: boolean) => f.db.query(`UPDATE project_file_manifest SET index_status=?, error_message=? WHERE id=?`)
        .run(yes ? 'indexed' : 'error', yes ? null : 'c8f1 probe', probe);
      // A: the open's full count finds the source not ready; a file added then reaches the 8B after it is ready again.
      ready(false);
      const a = addFile('c8f1-a.md', 'FILE A: a file added while the source is not ready.');
      await during(f.p, () => { void f.runtime.resume('startup'); });
      expect(has8b(f.db, lead, a)).toBe(false);
      ready(true);
      await during(f.p, () => nudgeDrains(f.db));
      expect(has8b(f.db, lead, a)).toBe(true);
      // B: the mark was taken ready; a file added while the source is not ready stays tracked and drains once it is ready.
      ready(false);
      const b = addFile('c8f1-b.md', 'FILE B: a file added while the source is not ready again.');
      await during(f.p, () => nudgeDrains(f.db));
      expect(has8b(f.db, lead, b)).toBe(false);
      ready(true);
      const sqls = await during(f.p, () => nudgeDrains(f.db));
      expect(has8b(f.db, lead, b)).toBe(true);
      expect(sqls.filter(wholeFamily)).toEqual([]); // the tracked row, not a full count
    } finally { f.close(); }
  });

  // GPT re-audit R1 (its reproduction, adopted): a full count and the readiness its mark saves are one assessment. Another
  // WAL connection makes the file source not ready between the mark's readiness read and the count's gate, then ready
  // again, with no receipt, log or source-row change (true -> false -> true). The three rows that needed the 8B before the
  // mark must be either counted (the full run drains them) or behind a saved not-ready, so the next nudge counts fully.
  test('a full count and its saved readiness are one snapshot: a concurrent not-ready/ready flip hides no file work', async () => {
    const path = join(createIsolatedTestDir('cp108-nudge-readiness-race'), 'sams.db');
    const db = migratedDb(path), p = fake8b();
    arrange(db, 'files', 'active');
    seedReadyFiles(db, ['pending before the full mark', 'second file', 'third file']);
    expect(await backfillFileEmbeddings(db, new WriterProvider())).toBe(3); // nomic current; only the 8B needs these rows
    const keep = db.query<{ id: number }, []>('SELECT min(id) AS id FROM project_file_manifest').get()!.id;
    const other = new Database(path);
    expect(loadExtensions(other).vecLoaded).toBe(true);
    const receipt = JSON.stringify(readFileSourceReceipt(db));
    const policy = readFileSourceReceipt(db)!.policy_fingerprint;
    let reads = 0;
    // After the first manifest aggregate returns, the other connection commits two classified access errors, over the
    // three-file source's exception bound of one.
    const hooked = new Proxy(db, { get(target, prop) {
      const x = Reflect.get(target, prop, target);
      if (prop !== 'query' && prop !== 'prepare') return typeof x === 'function' ? x.bind(target) : x;
      return (sql: string, ...rest: unknown[]) => {
        const stmt = (x as (...a: unknown[]) => object).call(target, sql, ...rest);
        if (!sql.trimStart().startsWith('WITH m AS (')) return stmt;
        return new Proxy(stmt, { get(s, q) {
          const m = Reflect.get(s, q, s);
          if (q !== 'get') return typeof m === 'function' ? m.bind(s) : m;
          return (...a: unknown[]) => {
            const value = (m as (...b: unknown[]) => unknown).apply(s, a);
            if (++reads === 1) other.query(`UPDATE project_file_manifest SET index_status='error', source_revision=source_revision+1,
              error_message=json_object('v',1,'policy',?,'kind','access','revision',source_revision+1) WHERE id<>?`).run(policy, keep);
            return value;
          };
        } });
      };
    } });
    const tracker = createFamilyWorkTracker(hooked, resolverFor(p));
    try {
      const counted = tracker.full();
      expect(reads).toBe(2); // the mark's readiness read, then the count's gate; the commit landed between them
      expect(fileSourceState(db, { verifySpans: false })).toMatchObject({ exception_files: 2, unclassified_errors: 0, exception_bound_ok: false });
      other.query("UPDATE project_file_manifest SET index_status='indexed', error_message=NULL, source_revision=source_revision+1 WHERE id<>?").run(keep);
      expect(JSON.stringify(readFileSourceReceipt(db))).toBe(receipt); // no receipt change throughout
      expect(spaceFamilyWork(db, resolverFor(p))).toBe(3);
      const next = tracker.incremental();
      expect(counted === 3 || next === null).toBe(true); // coherent: counted, or the next count is full
      expect(counted).toBe(3); // one snapshot: the count did not see the other connection's commit
    } finally { other.close(); db.close(); }
  });
});
