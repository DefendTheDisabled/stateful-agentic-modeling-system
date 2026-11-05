/** CP-stm-108 G-REHEARSE (8.6 as amended by 12.5 S2/S8 and 12.9), fake-provider arms: interruptions (worker death,
 * supervisor abort, window close and reopen, two windows at once), the selection-change boundary, claims, failures and
 * the session-source invariant. Real 8B fills, progress hours, throughput and write latency follow through stream A's
 * worker and the ISC machine queue. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { loadExtensions } from '../../src/core/database.js';
import { consumerFamilies, readVectorConsumer } from '../../src/embedding/space-families.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies, FAMILY_CLAIM_EXPIRY_MS, familyBackoffMs } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, familyCounts, reconcileVectorConsumers, spaceSwitchStatus, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import type { ReportedEmbeddings } from '../../src/types.js';
import { seedSession } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, longText, migratedDb, Q, resolverFor, set8b, type FakeProvider } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const opened: Database[] = [];
const dirs: string[] = [];
beforeEach(() => {
  __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});
const fresh = (path = ':memory:') => { const db = migratedDb(path); opened.push(db); return db; };
const filePath = () => { const dir = createIsolatedTestDir('cp108-rehearse'); dirs.push(dir); return join(dir, 'sams.db'); };
/** A second window's connection on the same database file. */
function second(path: string): Database {
  const db = new Database(path);
  db.exec('PRAGMA busy_timeout=5000'); db.exec('PRAGMA foreign_keys=ON');
  expect(loadExtensions(db).vecLoaded).toBe(true);
  opened.push(db);
  return db;
}
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true, ...over,
});
const lead = set8b('state').lead;
const pieces = set8b('state').pieces!;
const n = (db: Database, sql: string, ...args: (string | number)[]) => db.query<{ n: number }, (string | number)[]>(sql).get(...args)!.n;
const work = (db: Database, id: number, table = lead) => db.query<{ state: string; attempts: number; retry_after: number | null; reason: string | null }, [string, number]>(
  'SELECT state, attempts, retry_after, reason FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').get(table, id);
const hasLead = (db: Database, id: number) => !!db.query(`SELECT 1 FROM ${lead} WHERE rowid=?`).get(id);

/** A fake 8B provider that counts each text it embedded successfully; optional gate and per-call delay. */
interface Counted extends FakeProvider { ok: Map<string, number>; gate: Promise<void> | null; delayMs: number; crash: (text: string) => boolean; crashes: number }
function counted(delayMs = 0): Counted {
  const p = fake8b() as Counted;
  p.ok = new Map(); p.gate = null; p.delayMs = delayMs; p.crash = () => false; p.crashes = 0;
  const inner = p.embedDocumentBatchAttributed!.bind(p);
  p.embedDocumentBatchAttributed = async (texts: string[]): Promise<ReportedEmbeddings> => {
    if (p.gate) await p.gate;
    if (p.delayMs) await Bun.sleep(p.delayMs);
    if (texts.some(p.crash)) { p.crashes++; return { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'service' }; }
    const out = await inner(texts);
    if (!out.failureClass) for (const text of texts) p.ok.set(text, (p.ok.get(text) ?? 0) + 1);
    return out;
  };
  return p;
}
/** Entries with unique content: `short` short ones and `long` over 2,048 units (lead + piece set each). */
function seed(db: Database, short: number, long: number): number[] {
  const ids: number[] = [];
  for (let i = 0; i < short; i++) ids.push(addEntry(db, `rehearsal entry ${i}`));
  for (let i = 0; i < long; i++) ids.push(addEntry(db, longText(`rehearsal long ${i}`)));
  return ids;
}
/** Every text the state fill must embed: each entry's lead and, for long content, each balanced piece. */
function wanted(db: Database): string[] {
  const out: string[] = [];
  for (const { content } of db.query<{ content: string }, []>('SELECT content FROM state_entries ORDER BY id').all()) {
    out.push(content);
    if (content.length > 2048) for (const span of splitBalancedSpans(content, 2048)) out.push(content.slice(span.start, span.end));
  }
  return out;
}
/** No lost and no duplicated rows: every wanted text was embedded successfully exactly once across all windows; every
 * entry has one lead and every long entry one complete piece set; no claim or work row remains. */
function expectCompleteOnce(db: Database, providers: readonly Counted[], lostCall: ReadonlySet<string> = new Set()) {
  const total = new Map<string, number>();
  for (const p of providers) for (const [text, k] of p.ok) total.set(text, (total.get(text) ?? 0) + k);
  const expected = wanted(db);
  expect(new Set(expected).size).toBe(expected.length); // the instrument needs unique texts
  for (const text of expected) expect(total.get(text) ?? 0).toBe(lostCall.has(text) ? 2 : 1);
  expect(total.size).toBe(expected.length);
  const entries = n(db, 'SELECT count(*) AS n FROM state_entries');
  expect(n(db, `SELECT count(*) AS n FROM ${lead}`)).toBe(entries);
  expect(n(db, 'SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?', lead)).toBe(entries);
  expect(n(db, `SELECT count(*) AS n FROM ${pieces}`)).toBe(n(db, 'SELECT count(*) AS n FROM state_entries WHERE length(content) > 2048'));
  expect(n(db, 'SELECT count(*) AS n FROM vector_family_work')).toBe(0);
}
const target = (db: Database) => consumerFamilies(db, 'state').find(f => f.role === 'target')!;
const drain = (db: Database, p: Counted, over: Partial<Parameters<typeof drainSpaceFamilies>[2]> = {}) =>
  drainSpaceFamilies(db, p, { owner: 'rehearsal', resolver: resolverFor(p), ...over });

// ─── Interruptions ──────────────────────────────────────────────────────────

test('worker death mid-fill: the failed call counts one attempt per row, the rest go back; recovery completes with nothing lost or doubled; progress counts are exact', async () => {
  const db = fresh();
  seed(db, 90, 6);
  arrange(db, 'state', 'target');
  const p = counted();
  await drain(db, p, { maxCalls: 1 });
  p.failAll = 'service'; // the worker dies on the next call
  const died = await drain(db, p);
  expect(died).toMatchObject({ calls: 1, failedCalls: 1, embedded: 0 });
  const waiting = n(db, "SELECT count(*) AS n FROM vector_family_work WHERE state='waiting' AND attempts=1");
  expect(waiting).toBeGreaterThan(0);
  expect(n(db, "SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'")).toBe(0);
  // Progress at the interruption is exact against the source rows.
  const counts = familyCounts(db, 'state', target(db));
  expect(counts.current).toBe(96);
  expect(counts.complete).toBe(n(db, `SELECT count(*) AS n FROM ${lead}`));
  expect(counts.pending).toBe(counts.current - counts.complete + counts.piecesPending); // pending counts piece sets too
  p.failAll = null;
  await drain(db, p, { now: () => Date.now() + familyBackoffMs(1) + 1 });
  expectCompleteOnce(db, [p]);
  expect(familyCounts(db, 'state', target(db))).toMatchObject({ complete: 96, pending: 0, piecesComplete: 6, piecesPending: 0 });
});

test('supervisor abort gives its claims back at once (another window resumes now); a hard kill leaves them to the 10-minute expiry', async () => {
  for (const arm of ['abort', 'hard-kill'] as const) {
    const path = filePath();
    const a = fresh(path);
    seed(a, 70, 3);
    arrange(a, 'state', 'target');
    const pa = counted();
    let release!: () => void;
    pa.gate = new Promise<void>(resolve => { release = resolve; });
    const ctrl = new AbortController();
    const running = drain(a, pa, { owner: 'A', signal: ctrl.signal });
    await Bun.sleep(20);
    const claimed = n(a, "SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'");
    expect(claimed).toBeGreaterThan(0);
    if (arm === 'abort') {
      ctrl.abort(); release();
      expect((await running).interrupted).toBe(true);
      expect(n(a, "SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'")).toBe(0);
    } // hard kill: the call never returns and nothing releases (the gate stays shut)
    const b = second(path);
    const pb = counted();
    await drain(b, pb, { owner: 'B' }); // now: a resumed window
    if (arm === 'abort') { expectCompleteOnce(b, [pa, pb]); continue; }
    // Calibration: the same path with the claims still held leaves exactly those rows for the expiry.
    expect(n(b, "SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'")).toBe(claimed);
    expect(n(b, `SELECT count(*) AS n FROM ${lead}`)).toBeLessThan(73);
    await drain(b, pb, { owner: 'B', now: () => Date.now() + FAMILY_CLAIM_EXPIRY_MS + 1 });
    expectCompleteOnce(b, [pa, pb]);
  }
});

test('a window closes mid-call and reopens: before or after the connection closes, the fill resumes with nothing lost or doubled', async () => {
  for (const order of ['abort-then-close', 'close-before-settle'] as const) {
    const path = filePath();
    const a = fresh(path);
    seed(a, 50, 2);
    arrange(a, 'state', 'target');
    const pa = counted();
    let release!: () => void;
    pa.gate = new Promise<void>(resolve => { release = resolve; });
    const ctrl = new AbortController();
    const running = drain(a, pa, { owner: 'A', signal: ctrl.signal });
    await Bun.sleep(20);
    ctrl.abort();
    if (order === 'abort-then-close') { release(); await running; a.close(); }
    else { a.close(); release(); await running; } // the give-back meets a closed connection: claims expire
    const b = second(path);
    const pb = counted();
    const expired = order === 'close-before-settle' ? FAMILY_CLAIM_EXPIRY_MS + 1 : 0;
    await drain(b, pb, { owner: 'B', now: () => Date.now() + expired });
    // A call whose connection closed before it settled cannot be stored: only its texts are embedded again.
    expectCompleteOnce(b, [pa, pb], order === 'close-before-settle' ? new Set(pa.calls.at(-1)) : new Set());
  }
});

test('two windows fill the same project at once: every row is embedded by exactly one of them', async () => {
  const path = filePath();
  const a = fresh(path);
  seed(a, 160, 8);
  arrange(a, 'state', 'target');
  const b = second(path);
  const pa = counted(2), pb = counted(3);
  const [ra, rb] = await Promise.all([drain(a, pa, { owner: 'A' }), drain(b, pb, { owner: 'B' })]);
  // Calibration: both windows did work, so the claims (not one idle window) are what kept rows single.
  expect(ra.embedded).toBeGreaterThan(0); expect(rb.embedded).toBeGreaterThan(0);
  expectCompleteOnce(a, [pa, pb]);
});

// ─── Boundaries ─────────────────────────────────────────────────────────────

test('a second window with a changed computer selection parks the target while the first verifies: the first does not commit', async () => {
  for (const arm of ['changed', 'control'] as const) {
    const path = filePath();
    const a = fresh(path);
    seed(a, 12, 2);
    const forward = env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] } });
    reconcileVectorConsumers(a, forward);
    const p = counted();
    await drain(a, p);
    let release!: () => void;
    p.gate = new Promise<void>(resolve => { release = resolve; }); // holds the integrity sample
    const advancing = createSpaceSwitchSupervisor(a, forward, resolverFor(p)).advance();
    await Bun.sleep(20);
    if (arm === 'changed') reconcileVectorConsumers(second(path), env()); // the other window's selection is nomic
    release();
    const out = await advancing;
    const row = readVectorConsumer(a, 'state')!;
    // (An empty consumer's target, here sessions, switches at once: nothing to cover.)
    if (arm === 'control') { expect(out.switched).toContain('state'); expect(row.active_table).toBe(lead); continue; }
    expect(out.switched).toEqual([]);
    expect(row).toMatchObject({ active_table: 'vec_state_entries', target_table: lead });
    expect(row.parked_at).not.toBeNull();
  }
});

// ─── Failures (S2, S8) ──────────────────────────────────────────────────────

test('three transient failures on one row, then recovery without an edit: re-made, never unembeddable; status lists it at three attempts', async () => {
  const db = fresh();
  const id = addEntry(db, 'transient row');
  arrange(db, 'state', 'target');
  const p = counted();
  p.failAll = 'service';
  let now = 1_000_000;
  for (let k = 1; k <= 3; k++) {
    await drain(db, p, { now: () => now });
    expect(work(db, id)).toMatchObject({ state: 'waiting', attempts: k, reason: null });
    now += familyBackoffMs(k);
  }
  const status = spaceSwitchStatus(db)!.find(c => c.consumer === 'state')!;
  expect(status.target!.rowsWithThreeOrMoreAttempts).toBe(1);
  expect(status.attemptRows).toEqual([{ table: lead, rowid: id, attempts: 3, retryAfter: now }]);
  p.failAll = null;
  expect((await drain(db, p, { now: () => now })).embedded).toBe(1);
  expect(hasLead(db, id)).toBe(true); expect(work(db, id)).toBeNull();
  expect(spaceSwitchStatus(db)!.find(c => c.consumer === 'state')!.target!.rowsWithThreeOrMoreAttempts).toBe(0);
});

/** A provider whose worker refuses a call carrying an over-long input as a whole (S8: input_too_long, no item index). */
function refusing(isLong: (text: string) => boolean): Counted {
  const p = counted();
  const inner = p.embedDocumentBatchAttributed!.bind(p);
  p.embedDocumentBatchAttributed = async (texts: string[]) => texts.some(isLong)
    ? { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'input_too_long' as never } : inner(texts);
  return p;
}
const REFUSAL = JSON.stringify({ reason: 'input_too_long', limit: 4095 });

test('one over-long input among 63 neighbours on either side of a call boundary: only it is marked; the neighbours store on the immediate retry', async () => {
  for (const at of [31, 32]) { // the last text of the first 32-text call, and the first of the second
    const db = fresh();
    const ids: number[] = [];
    for (let i = 0; i < 64; i++) ids.push(addEntry(db, i === at ? `OVERLONG input ${i}` : `neighbour ${i}`));
    arrange(db, 'state', 'target');
    const p = refusing(text => text.startsWith('OVERLONG'));
    const out = await drain(db, p);
    expect(out).toMatchObject({ embedded: 63, refused: 1 });
    expect(work(db, ids[at]!)).toMatchObject({ state: 'unembeddable', reason: REFUSAL });
    expect(n(db, 'SELECT count(*) AS n FROM vector_family_work')).toBe(1);
    expect(n(db, `SELECT count(*) AS n FROM ${lead}`)).toBe(63);
  }
});

test('an all-refused call marks each of its rows; the next call stores; a real failure without an over-long input records no refusal', async () => {
  const db = fresh();
  const bad = Array.from({ length: 32 }, (_, i) => addEntry(db, `OVERLONG ${i}`));
  const good = Array.from({ length: 32 }, (_, i) => addEntry(db, `fine ${i}`));
  arrange(db, 'state', 'target');
  expect(await drain(db, refusing(text => text.startsWith('OVERLONG')))).toMatchObject({ embedded: 32, refused: 32 });
  for (const id of bad) expect(work(db, id)).toMatchObject({ state: 'unembeddable', reason: REFUSAL });
  for (const id of good) expect(hasLead(db, id)).toBe(true);

  const db2 = fresh();
  const ids = Array.from({ length: 10 }, (_, i) => addEntry(db2, i === 4 ? 'model fails here' : `ok ${i}`));
  arrange(db2, 'state', 'target');
  const p = counted();
  p.failText = text => text === 'model fails here';
  expect(await drain(db2, p)).toMatchObject({ embedded: 9, refused: 0 });
  expect(work(db2, ids[4]!)).toMatchObject({ state: 'waiting', attempts: 1, reason: null });
});

test('S2: a row that takes the worker down each time backs off to one dispatch a day; healthy rows are at most delayed, never marked', async () => {
  const db = fresh();
  const ids = Array.from({ length: 40 }, (_, i) => addEntry(db, i === 5 ? 'POISON row' : `healthy ${i}`));
  arrange(db, 'state', 'target');
  const p = counted();
  p.crash = text => text === 'POISON row';
  const DAY = 24 * 3600 * 1000, t0 = 1_000_000;
  let now = t0, healthyDoneAt: number | null = null;
  const crashTimes: number[] = [];
  while (now < t0 + 6 * DAY) {
    const before = p.crashes;
    await drain(db, p, { now: () => now });
    if (p.crashes > before) crashTimes.push(now);
    if (healthyDoneAt === null && ids.filter((_, i) => i !== 5).every(id => hasLead(db, id))) healthyDoneAt = now;
    const due = db.query<{ due: number | null }, []>("SELECT min(retry_after) AS due FROM vector_family_work WHERE state='waiting'").get()!.due;
    if (due === null) break;
    now = Math.max(now + 1, due);
  }
  // Healthy rows sharing the poison's calls are delayed by two backoffs at most (30 s + 60 s), then dispatched alone.
  expect(healthyDoneAt! - t0).toBeLessThanOrEqual(familyBackoffMs(1) + familyBackoffMs(2) + 10);
  for (const [i, id] of ids.entries()) if (i !== 5) { expect(hasLead(db, id)).toBe(true); expect(work(db, id)).toBeNull(); }
  expect(work(db, ids[5]!)).toMatchObject({ state: 'waiting', reason: null }); // never unembeddable
  const perDay = Array.from({ length: 6 }, (_, d) => crashTimes.filter(t => t >= t0 + d * DAY && t < t0 + (d + 1) * DAY).length);
  expect(perDay).toEqual([12, 1, 1, 1, 1, 1]); // 30 s x 2^(attempts - 1), capped at 24 h
});

// ─── Session source rows (state-model:1193) ────────────────────────────────

test('the session fill changes no session source row: ids, metadata, text and admission are byte-identical before and after', async () => {
  const db = fresh();
  for (let s = 0; s < 4; s++) for (let m = 0; m < 5; m++) seedSession(db, `session ${s} message ${m} text`, m, `ses_rehearse_${s}`);
  const snapshot = () => JSON.stringify({
    meta: db.query('SELECT * FROM session_message_embeddings ORDER BY id').all(),
    fts: db.query('SELECT rowid, session_id, message_id, chunk_index, content FROM session_content_fts ORDER BY rowid').all(),
    admitted: db.query('SELECT * FROM session_index_directories ORDER BY session_id').all(),
  });
  const before = snapshot();
  const set = arrange(db, 'sessions', 'target');
  const p = counted();
  await drainSpaceFamilies(db, p, { owner: 'rehearsal', resolver: resolverFor(p), consumers: ['sessions'] });
  expect(n(db, 'SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?', set.lead)).toBe(20);
  expect(snapshot()).toBe(before);
  // Calibration: the same snapshot sees a one-column change.
  db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=(SELECT min(id) FROM session_message_embeddings)").run();
  expect(snapshot()).not.toBe(before);
});
