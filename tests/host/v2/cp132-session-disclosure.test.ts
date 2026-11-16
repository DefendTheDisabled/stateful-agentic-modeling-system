/**
 * CP-stm-132 Part C: a v2 session_search that searched other projects' sessions says they were matched by words only.
 * Disclosure only: P7 formats, IndexNotReady/withheld behaviour and every result set are unchanged.
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 *   bun run test -- tests/host/v2/cp132-session-disclosure.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { openFederation, registerProject } from '../../../src/core/federation.js';
import { searchIndexedSessions, IndexNotReady } from '../../../src/host/v2/session-index-search.js';
import { P7_KEY } from '../../../src/host/v2/session-index.js';
import { bindSessionSource } from '../../../src/session/session-directory.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { meaningCue, withSemanticUnavailable, WORD_ONLY_CUE } from '../../../src/embedding/visibility.js';
import { presentSessionSearch } from '../../../src/plugin/session-search-page.js';
import { READ_NOTE_SESSION_SEARCH } from '../../../src/plugin/read-output-text.js';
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
function world() {
  const root = createIsolatedTestDir('cp132-session-disclosure-');
  const host = own(v2Database(join(root, 'host.db'))), source = bindSessionSource(host, host.filename);
  const fed = own(openFederation(root)), local = own(migratedDb());
  project(local, 'home', 'home-uuid', source);
  for (const [name, uuid, state] of [['remote-ok', 'ok-uuid', 'reconciled'], ['remote-stale', 'stale-uuid', 'reconciling']] as const) {
    const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
    const db = migratedDb(join(dir, '.state', 'sams.db')); project(db, name, uuid, source, state); db.close();
    registerProject(fed, uuid, dir, name);
  }
  const state = { db: local, readDb: local, projectPath: join(root, 'home'), embeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS,
    federationDb: fed, federationReadDb: fed, federation: { current: { state: 'selected' } } } as unknown as SAMSPluginState;
  return { host, state };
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
});
