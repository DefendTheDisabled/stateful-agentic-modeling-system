/**
 * CP-stm-132 Part C: a v2 session_search that searched other projects' sessions says they were searched by words only.
 * Disclosure only: P7 formats, IndexNotReady/withheld behaviour and every result set are unchanged; the clause's bytes count
 * toward the page budget like any note clause (a page at the budget defers its last row to the next page).
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 *   bun run test -- tests/host/v2/cp132-session-disclosure.test.ts
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { openFederation, registerProject } from '../../../src/core/federation.js';
import { searchIndexedSessions, IndexNotReady } from '../../../src/host/v2/session-index-search.js';
import { P7_KEY } from '../../../src/session/session-index-progress.js';
import { bindSessionSource, certifySession, directoryKey } from '../../../src/session/session-directory.js';
import { indexNormalizedSessionMessage } from '../../../src/session/session-embeddings.js';
import { bindDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { SearchLeaseDatabase } from '../../../src/core/search-scope.js';
import * as loop from '../../../src/core/loop-yield.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { meaningCue, withSemanticUnavailable, WORD_ONLY_CUE } from '../../../src/embedding/visibility.js';
import { presentSessionSearch } from '../../../src/plugin/session-search-page.js';
import { READ_NOTE_SESSION_SEARCH } from '../../../src/plugin/read-output-text.js';
import { formatLinedOutput } from '../../../src/plugin/search-output.js';
import { migratedDb } from '../../fixtures/cp108-families.js';
import { ensureSessionFTS } from '../../session/session-test-helpers.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { v2Database } from './fixtures/v2-db.js';

const opened = new Set<Database>();
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(() => { for (const db of opened) db.close(); opened.clear(); });

function project(db: Database, name: string, uuid: string, source: string | null, state: 'reconciled' | 'reconciling' = 'reconciled') {
  ensureSessionFTS(db);
  const put = db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)');
  put.run('project_name', name); put.run('project_uuid', uuid); put.run('backup_change_counter', '0');
  put.run(P7_KEY, JSON.stringify({ version: 1, state, source, epoch: 'cp132', retired_chunks: 0, no_readable_text_match: 0, absent_session_chunks: 0 }));
}
function world(threeRemotes = false) {
  const root = createIsolatedTestDir('cp132-session-disclosure-');
  const host = own(v2Database(join(root, 'host.db'))), source = bindSessionSource(host, host.filename);
  const fed = own(openFederation(root)), local = own(migratedDb());
  project(local, 'home', 'home-uuid', source);
  const peers = [['remote-ok', 'ok-uuid', 'reconciled'], ['remote-stale', 'stale-uuid', 'reconciling']] as const;
  const home = join(root, 'home');
  function seed(db: Database, dir: string, id: string) {
    certifySession(db, id, directoryKey(dir)!, source!);
    indexNormalizedSessionMessage({ samsDb: db, sessionId: id, messageIndex: 0, fullText: 'CP125SHARED evidence here',
      role: 'user', embeddingProvider: null, vecAvailable: false, mode: 'insert-ignore' });
  }
  if (threeRemotes) seed(local, home, 'home');
  for (const [name, uuid, state] of threeRemotes ? [...peers, ['remote-next', 'next-uuid', 'reconciled'] as const] : peers) {
    const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
    const db = migratedDb(join(dir, '.state', 'sams.db')); project(db, name, uuid, source, state);
    if (threeRemotes) seed(db, dir, name);
    db.close();
    registerProject(fed, uuid, dir, name);
  }
  const state = { db: local, readDb: local, projectPath: home, embeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS,
    federationDb: fed, federationReadDb: fed, federation: { current: { state: 'selected' } } } as unknown as SAMSPluginState;
  return { host, state, fed, local };
}

describe('CP-132 searchIndexedSessions: words_only_projects', () => {
  test('lists exactly the other projects this call searched; never the own project or a failed one', async () => {
    const w = world();
    const current = await searchIndexedSessions(w.state, w.host, { query: 'ANYTHING' });
    expect('words_only_projects' in current).toBe(false);
    const single = await searchIndexedSessions(w.state, w.host, { query: 'ANYTHING', project: 'remote-ok' });
    expect(single.words_only_projects).toEqual(['remote-ok']);
    const all = await searchIndexedSessions(w.state, w.host, { query: 'ANYTHING', project: 'all' });
    expect(all.words_only_projects).toEqual(['remote-ok']);
    expect(all.partial_failures!.map(f => f.project)).toEqual(['remote-stale']); // failed: listed as a failure, not as searched
    expect(all.results).toEqual([]);
  });
  test('a remote that is not reconciled still raises IndexNotReady for a single-project search (unchanged)', async () => {
    const w = world();
    await expect(searchIndexedSessions(w.state, w.host, { query: 'ANYTHING', project: 'remote-stale' })).rejects.toBeInstanceOf(IndexNotReady);
  });
});

describe('CP-107 S1: real event-loop turns between remote project leases only', () => {
  const remoteOrder = (fed: Database) => fed.query<{ id: string; name: string }, []>(
    'SELECT id,name,path,db_relative,created_at FROM projects WHERE active=1').all();
  const all = { query: 'CP125SHARED', project: 'all' };

  test('multi-target hits, stable ties, partial failures and words-only projects are unchanged; each prior lease closes before its turn', async () => {
    const w = world(true);
    const slice = loop.LOOP_YIELD.sliceMs;
    const closed = spyOn(SearchLeaseDatabase.prototype, 'close');
    const actual = loop.yieldToLoop;
    const atTurn: number[] = [];
    const turn = spyOn(loop, 'yieldToLoop').mockImplementation(async () => {
      expect(w.host.inTransaction || w.local.inTransaction || w.fed.inTransaction).toBe(false);
      atTurn.push(closed.mock.calls.length);
      await actual();
    });
    try {
      loop.LOOP_YIELD.sliceMs = Infinity;
      const noTurn = await searchIndexedSessions(w.state, w.host, all);
      expect(turn).toHaveBeenCalledTimes(0);
      expect(closed).toHaveBeenCalledTimes(3);
      closed.mockClear();
      loop.LOOP_YIELD.sliceMs = 0;
      const turned = await searchIndexedSessions(w.state, w.host, all);
      expect(turned).toEqual(noTurn);
      const good = remoteOrder(w.fed).map(p => p.name).filter(n => n !== 'remote-stale');
      expect(turned.results.map(r => r.session_id)).toEqual(['home', ...good]);
      expect(turned.results[1]!.score).toBe(turned.results[2]!.score);
      expect(turned.words_only_projects).toEqual(good);
      expect(turned.partial_failures!.map(f => f.project)).toEqual(['remote-stale']);
      expect(atTurn).toEqual([1, 2]);
      expect(closed).toHaveBeenCalledTimes(3);
      const local = await searchIndexedSessions(w.state, w.host, { query: all.query });
      expect(local.results.map(r => r.session_id)).toEqual(['home']);
      const single = await searchIndexedSessions(w.state, w.host, { ...all, project: 'remote-ok' });
      expect(single.results.map(r => r.session_id)).toEqual(['remote-ok']);
      expect(single.words_only_projects).toEqual(['remote-ok']);
      expect(turn).toHaveBeenCalledTimes(2);
      expect(closed).toHaveBeenCalledTimes(3);

      // Even at the threshold a caller-owned transaction is not pierced by a real turn.
      w.local.exec('BEGIN');
      try {
        expect(await searchIndexedSessions(w.state, w.host, all)).toEqual(noTurn);
        expect(w.local.inTransaction).toBe(true);
        expect(turn).toHaveBeenCalledTimes(2);
      } finally { w.local.exec('ROLLBACK'); }
      w.fed.query("UPDATE projects SET active=0 WHERE name<>'remote-ok'").run();
      expect((await searchIndexedSessions(w.state, w.host, all)).words_only_projects).toEqual(['remote-ok']);
      expect(turn).toHaveBeenCalledTimes(2);
      expect(closed).toHaveBeenCalledTimes(6);
    } finally { turn.mockRestore(); closed.mockRestore(); loop.LOOP_YIELD.sliceMs = slice; }
  });

  test('after a turn a changed target registration is not opened, and a closing activation cannot open another target', async () => {
    const w = world(true), next = remoteOrder(w.fed)[1]!;
    const slice = loop.LOOP_YIELD.sliceMs;
    const actual = loop.yieldToLoop;
    let admitted = 0, running = true;
    bindDatabaseAdmission(w.fed, () => { admitted++; });
    const turn = spyOn(loop, 'yieldToLoop');
    try {
      loop.LOOP_YIELD.sliceMs = 0;
      for (const column of ['created_at', 'active'] as const) {
        admitted = 0;
        const saved = w.fed.query<{ created_at: string; active: number }, [string]>('SELECT created_at,active FROM projects WHERE id=?').get(next.id)!;
        turn.mockImplementationOnce(async () => {
          if (column === 'created_at') w.fed.query('UPDATE projects SET created_at=? WHERE id=?').run('2001-01-01 00:00:00', next.id);
          else w.fed.query('UPDATE projects SET active=0 WHERE id=?').run(next.id);
          await actual();
        });
        const out = await searchIndexedSessions(w.state, w.host, all);
        expect(admitted).toBe(2);
        expect(out.words_only_projects).not.toContain(next.name);
        expect(out.partial_failures).toContainEqual({ project: next.name, error: expect.stringContaining('registration changed') });
        w.fed.query('UPDATE projects SET created_at=?,active=? WHERE id=?').run(saved.created_at, saved.active, next.id);
      }
      admitted = 0;
      turn.mockImplementationOnce(async () => { await actual(); running = false; });
      await expect(searchIndexedSessions(w.state, w.host, all, () => running)).rejects.toThrow('activation or federation changed');
      expect(admitted).toBe(1);
    } finally { turn.mockRestore(); loop.LOOP_YIELD.sliceMs = slice; }
  });
});

describe('CP-132 meaningCue: the remote-sessions clause', () => {
  const clause = (who: string) => `Sessions of ${who} were searched by words only; meaning search, when available, covers this project's sessions only.`;
  test('one, two, three and more projects; absent or empty lists add nothing', () => {
    expect(meaningCue({ words_only_projects: ['alpha'] })).toBe(`${clause('alpha')} ${WORD_ONLY_CUE}`);
    expect(meaningCue({ words_only_projects: ['alpha', 'beta'] })).toBe(`${clause('alpha and beta')} ${WORD_ONLY_CUE}`);
    expect(meaningCue({ words_only_projects: ['a', 'b', 'c'] })).toBe(`${clause('a, b and c')} ${WORD_ONLY_CUE}`);
    expect(meaningCue({ words_only_projects: ['a', 'b', 'c', 'd'] })).toBe(`${clause('4 other projects')} ${WORD_ONLY_CUE}`);
    expect(meaningCue({ words_only_projects: [] })).toBeUndefined();
    expect(meaningCue({ results: [] })).toBeUndefined();
    expect(meaningCue({ words_only_projects: [''] })).toBeUndefined();
  });
  test('the page note carries the clause on empty and non-empty pages; an own-project page is unchanged', () => {
    const finish = (value: Record<string, unknown>) => JSON.stringify(withSemanticUnavailable(value, null));
    const options = { offset: 0, limit: 10, budget: 1_000_000, finish };
    const row = { session_id: 's', message_index: 0, score: 1, excerpt: 'x' };
    const empty = JSON.parse(presentSessionSearch({ results: [], words_only_projects: ['remote-ok'] }, {}, options).text);
    expect(empty.note).toBe(`${clause('remote-ok')} ${WORD_ONLY_CUE}`);
    expect(empty.words_only_projects).toEqual(['remote-ok']);
    const full = JSON.parse(presentSessionSearch({ results: [row], words_only_projects: ['remote-ok'] }, {}, options).text);
    expect(full.note).toBe(`${READ_NOTE_SESSION_SEARCH} ${clause('remote-ok')} ${WORD_ONLY_CUE}`);
    const ownOnly = JSON.parse(presentSessionSearch({ results: [row] }, {}, options).text);
    expect(ownOnly.note).toBe(READ_NOTE_SESSION_SEARCH);
    expect('words_only_projects' in ownOnly).toBe(false);
  });
  // Audit M1 (2026-11-16T03-30_review_cp132-min-audit-gpt.md): the clause's bytes count toward the page's byte budget, like
  // every note clause, so only a page already at the budget defers its last row to the next page, with next_offset saying so.
  test('the clause fits inside the byte budget: identical rows with room; at the old fit boundary one row moves to the next page', () => {
    const finish = (value: Record<string, unknown>) => formatLinedOutput(withSemanticUnavailable(value, null), ['results']);
    const page = (n: number, extra: Record<string, unknown>) => {
      const rows = Array.from({ length: n }, (_, i) => ({ session_id: 'ses_fixture', message_index: i, role: 'assistant',
        content_excerpt: 'x'.repeat(280), score: 1 / (i + 1), match_type: 'keyword', project_name: 'remote' }));
      const presented = presentSessionSearch({ results: rows, ...extra }, {}, { offset: 0, limit: n, budget: 49_152, finish });
      expect(Buffer.byteLength(presented.text)).toBeLessThanOrEqual(49_152);
      return JSON.parse(presented.text) as { results: Array<{ message_index: number }>; next_offset: number | null; page: string };
    };
    // Room left: the same rows, page line and continuation as without the clause.
    const roomy = page(100, {}), roomyRemote = page(100, { words_only_projects: ['remote'] });
    expect(roomyRemote.results).toEqual(roomy.results); expect(roomyRemote.page).toBe(roomy.page);
    expect(roomyRemote.next_offset).toBe(roomy.next_offset);
    // At the boundary: one row fewer, and next_offset starts the next page at exactly the deferred row (none skipped).
    const full = page(200, {}), fullRemote = page(200, { words_only_projects: ['remote'] });
    expect(fullRemote.results.length).toBe(full.results.length - 1);
    expect(fullRemote.results).toEqual(full.results.slice(0, -1));
    expect(fullRemote.next_offset).toBe(fullRemote.results.length);
  });
});
