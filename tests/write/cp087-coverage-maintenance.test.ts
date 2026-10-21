/**
 * CP-stm-087 BD1/BD2/BD4/BD6: word-match-index installation, marker hooks, current-write maintenance, the external
 * drain/oracle and the backup-copy transition. Every write goes through the REAL writers (sams_write/update/supersede/
 * merge) or deliberately raw SQL standing in for an old-build or out-of-band writer.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:05-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase, getMigrationManifest } from '../../src/core/migrations.js';
import {
  SEARCH_COVERAGE_TRIGGERS, coverageStoreCondition, coverageTermKey, coverageTermValue, installSearchCoverage, resetSearchCoverageForCopy,
} from '../../src/core/search-coverage-schema.js';
import { documentTokens } from '../../src/read/search-experiment.js';
import { drainCoverageBatch, verifyCoverage, maintainWrittenCoverage } from '../../src/write/search-coverage-maintenance.js';
import { mergeEntries, supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { MergeInput, SessionContext, SupersedeInput, UpdateInput, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const WRITER: SessionContext = {
  session_id: 'ses_cp087_fixture', project_path: 'cp087-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp087-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-16T18:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  // Windows can hold WAL/SHM handles briefly after close; the supervised run root is removed by the test supervisor.
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

function project(): { db: Database; dir: string } {
  const dir = createIsolatedTestDir('cp087-cov');
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = OFF');
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  const meta: Array<[string, string]> = [['project_id', 'cp087'], ['project_uuid', 'c0870000-0000-4000-8000-000000000001'],
    ['project_name', 'cp087'], ['entry_sequence', '0'], ['session_counter', '25'], ['backup_change_counter', '0']];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of meta) stmt.run(key, value);
  return { db, dir };
}

async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input } as WriteInput, null, WRITER);
  expect(out.action).toBe('CREATE');
  return out.entry_id;
}
const rowId = (db: Database, entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
const pending = (db: Database) => db.query<{ entry_rowid: number }, []>('SELECT entry_rowid FROM search_cov_dirty ORDER BY entry_rowid').all().map(r => r.entry_rowid);
function postings(db: Database, id: number): string[] {
  return db.query<{ term_key: Uint8Array }, [number]>(`SELECT t.term_key FROM search_cov_posting p JOIN search_cov_term t ON t.term_id = p.term_id
    WHERE p.entry_rowid = ?`).all(id).map(r => coverageTermValue(new Uint8Array(r.term_key))).sort();
}
function tokens(db: Database, id: number): string[] {
  const row = db.query<{ title: string | null; content: string; section: string | null; tags: string | null; triggers: string | null }, [number]>(
    'SELECT title, content, section, tags, triggers FROM state_entries WHERE id = ?').get(id)!;
  return [...documentTokens(row)].sort();
}
function rawInsert(db: Database, entryId: string, content: string): number {
  return db.query<{ id: number }, [string, string]>(`INSERT INTO state_entries (entry_id, type, title, content, section, actor_type, confidence,
    epistemic_status, injection_priority, storage_strength, retrieval_strength, access_count, access_utility_sum, negative_feedback_count, created_at, modified_at)
    VALUES (?, 'observation', 'raw title', ?, 'raw', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 1, 1, 0, 0, 0, datetime('now'), datetime('now')) RETURNING id`)
    .get(entryId, content)!.id;
}

describe('CP-087 installation and guard', () => {
  test('migration 15 installs hooks whose stored SQL is exactly the guard constants; a fresh project is immediately ready', () => {
    const { db } = project();
    expect(getMigrationManifest().filter(m => m.version === 14 || m.version === 15)).toEqual([{ version: 14, name: 'cp087_search_observations' }, { version: 15, name: 'cp087_search_coverage' }]); // CP-stm-094 E adds 16 after them
    for (const [name, sql] of Object.entries(SEARCH_COVERAGE_TRIGGERS)) {
      expect(db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)!.sql).toBe(sql);
    }
    expect(coverageStoreCondition(db, true)).toEqual({ state: 'usable', pending: 0 });
  });

  test('negative controls: an altered hook, a missing store or another tokenizer each fail the guard', () => {
    const { db } = project();
    db.exec('DROP TRIGGER search_cov_mark_update');
    db.exec(SEARCH_COVERAGE_TRIGGERS.search_cov_mark_update.replace('BEGIN\n', 'BEGIN \n')); // one-byte whitespace change
    expect(coverageStoreCondition(db)).toEqual({ state: 'needs_build', reason: 'hook search_cov_mark_update differs' });
    installSearchCoverage(db);
    expect(coverageStoreCondition(db).state).toBe('usable');
    db.exec('DROP TABLE search_cov_term');
    expect(coverageStoreCondition(db)).toEqual({ state: 'needs_build', reason: 'table search_cov_term missing' });
    installSearchCoverage(db);
    db.exec("UPDATE search_cov_state SET tokenizer = tokenizer || 'x'");
    expect(coverageStoreCondition(db)).toEqual({ state: 'needs_build', reason: 'incompatible format or tokenizer' });
  });

  test('reinstall preserves disabled intent and marks every physical row pending; the key codec round-trips lone surrogates', async () => {
    const { db } = project();
    await create(db, { content: 'alpha beta' });
    await create(db, { content: 'gamma delta' });
    db.exec("UPDATE search_cov_state SET intent = 'disabled'");
    expect(installSearchCoverage(db)).toBe(2);
    expect(coverageStoreCondition(db)).toEqual({ state: 'disabled' });
    expect(pending(db).length).toBe(2);
    const odd = 'a\uD800b\u00e9';
    expect(coverageTermValue(coverageTermKey(odd))).toBe(odd);
    expect(Buffer.from(coverageTermKey('a')).toString('hex')).toBe('016100');
  });
});

describe('CP-087 marker hooks and current-write maintenance (BD4)', () => {
  test('S02/S04/S08/S09 maintain exactly the rows their statement wrote; backlog is never drained by a writer', async () => {
    const { db } = project();
    const a = await create(db, { title: 'Alpha', content: 'first lexical body', tags: ['t1'] });
    const b = await create(db, { content: 'second body' });
    expect(pending(db)).toEqual([]);
    expect(postings(db, rowId(db, a))).toEqual(tokens(db, rowId(db, a)));
    // Old-build / out-of-band writer: the INSERT hook marks it; nothing maintains it.
    const raw = rawInsert(db, 'c0870000-0000-4000-8000-000000000001:900', 'raw unmaintained words');
    expect(pending(db)).toEqual([raw]);
    // S04 metadata-only update on a clean row: no marker, no maintenance.
    const vb = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(b)!.version;
    await updateEntry(db, { entry_id: b, version: vb, confidence: 0.4, reason: 'metadata only' } as UpdateInput, null, WRITER);
    expect(pending(db)).toEqual([raw]);
    // S04 metadata-only update on the PENDING raw row: it stays pending (the writer does not drain backlog).
    const vr = db.query<{ version: number }, [number]>('SELECT version FROM state_entries WHERE id = ?').get(raw)!.version;
    await updateEntry(db, { entry_id: 'c0870000-0000-4000-8000-000000000001:900', version: vr, confidence: 0.5, reason: 'metadata only' } as UpdateInput, null, WRITER);
    expect(pending(db)).toEqual([raw]);
    // S04 lexical update on the pending row: THIS statement's postimage is maintained, so the row becomes clean.
    await updateEntry(db, { entry_id: 'c0870000-0000-4000-8000-000000000001:900', version: vr + 1, content: 'rewritten lexical body', reason: 'text' } as UpdateInput, null, WRITER);
    expect(pending(db)).toEqual([]);
    expect(postings(db, raw)).toEqual(tokens(db, raw));
    // S08 supersede: the successor is maintained; the predecessor's validity change needs no posting work.
    const succ = (await supersedeEntry(db, { entry_id: a, new_content: 'successor words here', reason: 'fixture' } as SupersedeInput, null, WRITER)).new_entry_id;
    expect(pending(db)).toEqual([]);
    expect(postings(db, rowId(db, succ))).toEqual(tokens(db, rowId(db, succ)));
    // S09 merge (sources aged past the writer's merge window).
    db.exec("UPDATE state_entries SET created_at = datetime('now','-3 days'), modified_at = datetime('now','-3 days')");
    const c = await create(db, { content: 'third body for merge' });
    db.exec("UPDATE state_entries SET created_at = datetime('now','-3 days'), modified_at = datetime('now','-3 days')");
    const merged = (await mergeEntries(db, { content: 'merged result words', source_entry_ids: [b, c] } as MergeInput, null, WRITER)).new_entry_id;
    expect(pending(db)).toEqual([]);
    expect(postings(db, rowId(db, merged))).toEqual(tokens(db, rowId(db, merged)));
    expect(verifyCoverage(db).mismatch_total).toBe(0);
  });

  test('marker hooks fire with recursive_triggers OFF, ignore same-value and non-lexical updates, and mark both ids of an identity change', async () => {
    const { db } = project();
    const id = rowId(db, await create(db, { content: 'body one' }));
    db.exec('PRAGMA recursive_triggers = OFF');
    db.query('UPDATE state_entries SET content = content, confidence = 0.3 WHERE id = ?').run(id);
    expect(pending(db)).toEqual([]);
    db.query("UPDATE state_entries SET content = 'body two' WHERE id = ?").run(id);
    expect(pending(db)).toEqual([id]);
    db.query("UPDATE state_entries SET tags = '[\"x\"]' WHERE id = ?").run(id); // already pending: no duplicate, no failure
    expect(pending(db)).toEqual([id]);
    // Identity change (no supported writer does this; the hook still marks both ids). A raw row has no FK children.
    const raw = rawInsert(db, 'c0870000-0000-4000-8000-000000000001:950', 'raw identity row');
    db.query('DELETE FROM search_cov_dirty').run();
    db.query('UPDATE state_entries SET id = 999 WHERE id = ?').run(raw);
    expect(pending(db)).toEqual([raw, 999]);
  });

  test('a derived-store failure rolls back only derived work: the source write commits and its row stays pending', async () => {
    const { db } = project();
    db.exec("CREATE TRIGGER cp087_test_break AFTER INSERT ON search_cov_posting BEGIN SELECT RAISE(ABORT, 'derived failure'); END");
    const id = await create(db, { content: 'committed despite derived failure' });
    expect(db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM state_entries WHERE entry_id = ?').get(id)!.n).toBe(1);
    expect(pending(db)).toEqual([rowId(db, id)]);
    db.exec('DROP TRIGGER cp087_test_break');
    // Disabled / incompatible stores are fenced: the writer leaves the marker alone.
    db.exec("UPDATE search_cov_state SET intent = 'disabled'");
    expect(maintainWrittenCoverage(db, [rowId(db, id)])).toBe('skipped');
    expect(pending(db)).toEqual([rowId(db, id)]);
  });
});

describe('CP-087 external drain and oracle (BD5 core)', () => {
  test('drain cleans in rowid order within its limit; tombstones lose their postings; verify finds nothing clean is stale', async () => {
    const { db } = project();
    const ids = [] as number[];
    for (let i = 0; i < 5; i++) ids.push(rawInsert(db, `c0870000-0000-4000-8000-000000000001:${800 + i}`, `word${i} shared`));
    expect(drainCoverageBatch(db, 2)).toEqual({ processed: 2, remaining: 3 });
    expect(pending(db)).toEqual(ids.slice(2));
    expect(drainCoverageBatch(db, 10)).toEqual({ processed: 3, remaining: 0 });
    db.query('DELETE FROM state_entries WHERE id = ?').run(ids[0]);
    expect(pending(db)).toEqual([ids[0]]);
    drainCoverageBatch(db, 10);
    expect(postings(db, ids[0])).toEqual([]);
    const v = verifyCoverage(db);
    expect(v).toMatchObject({ pending: 0, mismatch_total: 0, rows_checked: 4 });
  });

  test("f'3: drop hook, edit, recreate it identically — the guard cannot see it, the oracle does", async () => {
    const { db } = project();
    const id = rowId(db, await create(db, { content: 'original words' }));
    db.exec('DROP TRIGGER search_cov_mark_update');
    db.query("UPDATE state_entries SET content = 'changed words' WHERE id = ?").run(id);
    db.exec(SEARCH_COVERAGE_TRIGGERS.search_cov_mark_update);
    expect(coverageStoreCondition(db, true)).toEqual({ state: 'usable', pending: 0 });
    const v = verifyCoverage(db);
    expect(v.mismatch_total).toBe(1);
    expect(v.mismatched_rows).toEqual([id]);
  });
});

describe('CP-087 backup copy (BD6)', () => {
  test('complete store: postings cleared and every row pending, hooks/intent kept; absent stays absent; partial stays unchanged', async () => {
    const { db } = project();
    await create(db, { content: 'alpha' });
    await create(db, { content: 'beta' });
    db.exec("UPDATE search_cov_state SET intent = 'disabled'");
    expect(resetSearchCoverageForCopy(db)).toBe('reset');
    expect(pending(db).length).toBe(2);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_cov_posting').get()!.n).toBe(0);
    expect(coverageStoreCondition(db)).toEqual({ state: 'disabled' });
    db.exec('DROP TABLE search_cov_term');
    expect(resetSearchCoverageForCopy(db)).toEqual({ unchanged: 'table search_cov_term missing' });
    expect(pending(db).length).toBe(2);
    const bare = new Database(':memory:');
    bare.exec('CREATE TABLE state_entries (id INTEGER PRIMARY KEY)');
    expect(resetSearchCoverageForCopy(bare)).toBe('absent');
    bare.close();
  });
});
