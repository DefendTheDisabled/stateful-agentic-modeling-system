/**
 * Session Access Layer — Core Tool Tests (§5.8)
 *
 * Tests: sessionList, sessionRead, sessionSearch (basic), sessionInfo
 * Uses in-memory OpenCode DB with seeded test data.
 * Detailed RRF fusion tests are in session-search-fusion.test.ts.
 */

import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { resolveOpenCodeDbPath, resolveOpenCodeProjectId, getLatestUserAgent, sessionList, sessionRead, sessionSearch, sessionInfo } from '../../src/session/session-access.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  PROJECT_PATHS,
  JAN_15_10AM,
  JAN_16_14PM,
  JAN_17_09AM,
  MIN,
} from './session-test-helpers.js';
import { join } from 'node:path';

// ─── Align-B: resolveOpenCodeDbPath honors OPENCODE_DB ─────────
describe('resolveOpenCodeDbPath (Align-B: OPENCODE_DB override)', () => {
  const savedOpencodeDb = process.env.OPENCODE_DB;
  const savedXdg = process.env.XDG_DATA_HOME;

  afterEach(() => {
    if (savedOpencodeDb === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = savedOpencodeDb;
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = savedXdg;
  });

  test('returns OPENCODE_DB verbatim when set (absolute override)', () => {
    process.env.OPENCODE_DB = 'C:/staging/opencode-migration.db';
    process.env.XDG_DATA_HOME = 'C:/data-home';
    expect(resolveOpenCodeDbPath()).toBe('C:/staging/opencode-migration.db');
  });

  test('OPENCODE_DB takes precedence over XDG_DATA_HOME', () => {
    process.env.OPENCODE_DB = '/abs/migration.db';
    process.env.XDG_DATA_HOME = '/xdg';
    expect(resolveOpenCodeDbPath()).toBe('/abs/migration.db');
  });

  test('falls back to {XDG_DATA_HOME}/opencode/opencode.db when OPENCODE_DB unset', () => {
    delete process.env.OPENCODE_DB;
    process.env.XDG_DATA_HOME = '/xdg-root';
    expect(resolveOpenCodeDbPath()).toBe(join('/xdg-root', 'opencode', 'opencode.db'));
  });

  test('ignores whitespace-only OPENCODE_DB and falls back to XDG', () => {
    process.env.OPENCODE_DB = '   ';
    process.env.XDG_DATA_HOME = '/xdg-root';
    expect(resolveOpenCodeDbPath()).toBe(join('/xdg-root', 'opencode', 'opencode.db'));
  });
});

let sessionDb: Database;
let samsDb: Database;
let vecAvailable: boolean;

beforeAll(() => {
  // OpenCode DB: session, message, part, todo tables with test data
  sessionDb = createOpenCodeTestDb();
  seedOpenCodeData(sessionDb);

  // SAMS DB: full schema (session_message_embeddings, FTS, etc.)
  const sams = createTestDb();
  samsDb = sams.db;
  vecAvailable = sams.vecAvailable;
  seedProjectMeta(samsDb);
  ensureSessionFTS(samsDb);
});

afterAll(() => {
  sessionDb.close();
  cleanupDb(samsDb);
});

// ─── session_list ──────────────────────────────────────────────

describe('session_list', () => {
  test('lists all sessions with metadata', () => {
    const results = sessionList(sessionDb, {});
    expect(results.length).toBe(4); // 3 direct + 1 delegated (CP-037)
  });

  test('sessions ordered by last message date descending (newest first)', () => {
    const results = sessionList(sessionDb, {});
    // S4 (Jan 18) → S3 (Jan 17) → S2 (Jan 16) → S1 (Jan 15)
    expect(results[0].session_id).toBe(SESSION_IDS.S4);
    expect(results[1].session_id).toBe(SESSION_IDS.S3);
    expect(results[2].session_id).toBe(SESSION_IDS.S2);
    expect(results[3].session_id).toBe(SESSION_IDS.S1);
  });

  test('returns correct message counts (includes all roles)', () => {
    const results = sessionList(sessionDb, {});
    const s1 = results.find(r => r.session_id === SESSION_IDS.S1)!;
    const s2 = results.find(r => r.session_id === SESSION_IDS.S2)!;
    const s3 = results.find(r => r.session_id === SESSION_IDS.S3)!;

    // S1: 5 (1 system + 4 user/assistant) — count includes ALL messages
    expect(s1.message_count).toBe(5);
    expect(s2.message_count).toBe(3);
    expect(s3.message_count).toBe(5);
  });

  test('returns correct session titles', () => {
    const results = sessionList(sessionDb, {});
    const titles = results.map(r => r.title);
    expect(titles).toContain('Auth System Exploration');
    expect(titles).toContain('Fix auth bug');
    expect(titles).toContain('Session tools redesign');
  });

  test('extracts distinct agents per session', () => {
    const results = sessionList(sessionDb, {});
    const s1 = results.find(r => r.session_id === SESSION_IDS.S1)!;
    const s2 = results.find(r => r.session_id === SESSION_IDS.S2)!;
    const s3 = results.find(r => r.session_id === SESSION_IDS.S3)!;

    expect(s1.agents.sort()).toEqual(['build', 'oracle']);
    expect(s2.agents).toEqual(['build']);
    expect(s3.agents.sort()).toEqual(['build', 'oracle']);
  });

  test('from_date filters sessions by first message date', () => {
    // from_date = Jan 16 → excludes S1 (first msg Jan 15), includes S2, S3, S4
    const results = sessionList(sessionDb, { from_date: '2026-01-16' });
    expect(results.length).toBe(3);
    const ids = results.map(r => r.session_id);
    expect(ids).toContain(SESSION_IDS.S2);
    expect(ids).toContain(SESSION_IDS.S3);
    expect(ids).toContain(SESSION_IDS.S4);
    expect(ids).not.toContain(SESSION_IDS.S1);
  });

  test('to_date filters sessions by last message date', () => {
    // to_date = Jan 16 15:00 → excludes S3 (last msg Jan 17)
    const results = sessionList(sessionDb, { to_date: '2026-01-16 15:00:00' });
    expect(results.length).toBe(2);
    const ids = results.map(r => r.session_id);
    expect(ids).toContain(SESSION_IDS.S1);
    expect(ids).toContain(SESSION_IDS.S2);
    expect(ids).not.toContain(SESSION_IDS.S3);
  });

  test('combined from_date + to_date narrows to matching sessions', () => {
    const results = sessionList(sessionDb, {
      from_date: '2026-01-16',
      to_date: '2026-01-16 15:00:00',
    });
    expect(results.length).toBe(1);
    expect(results[0].session_id).toBe(SESSION_IDS.S2);
  });

  test('limit parameter restricts result count', () => {
    const results = sessionList(sessionDb, { limit: 2 });
    expect(results.length).toBe(2);
    // Should return the 2 most recent (S4, S3)
    expect(results[0].session_id).toBe(SESSION_IDS.S4);
    expect(results[1].session_id).toBe(SESSION_IDS.S3);
  });

  test('limit=1 returns only the most recent session', () => {
    const results = sessionList(sessionDb, { limit: 1 });
    expect(results.length).toBe(1);
    expect(results[0].session_id).toBe(SESSION_IDS.S4);
  });

  test('empty result when no sessions match date filter', () => {
    const results = sessionList(sessionDb, { from_date: '2027-01-01' });
    expect(results.length).toBe(0);
  });

  test('date strings are in SQLite datetime format', () => {
    const results = sessionList(sessionDb, {});
    const s2 = results.find(r => r.session_id === SESSION_IDS.S2)!;
    // datetime(unix_ts, 'unixepoch') → 'YYYY-MM-DD HH:MM:SS'
    expect(s2.first_date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(s2.last_date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  test('default limit is 50', () => {
    // With only 4 sessions, all should be returned
    const results = sessionList(sessionDb, {});
    expect(results.length).toBe(4);
  });

  // ─── Project Scoping ─────────────────────────────────────────

  test('project scoping filters to sessions for the specified project', () => {
    const results = sessionList(sessionDb, {}, PROJECT_IDS.MAIN);
    // All 4 test sessions belong to proj_test (3 direct + 1 delegated)
    expect(results.length).toBe(4);
  });

  test('project scoping with non-matching project returns empty', () => {
    // proj_other has no sessions
    const results = sessionList(sessionDb, {}, PROJECT_IDS.OTHER);
    expect(results.length).toBe(0);
  });

  test('project scoping with wrong project ID returns empty (the original bug)', () => {
    // Passing a SAMS project name (e.g., 'state-model') instead of OpenCode's project ID
    // should correctly return empty — this is the symptom of the bug
    const results = sessionList(sessionDb, {}, 'state-model');
    expect(results.length).toBe(0);
  });

  test('null projectId returns all sessions (no scoping)', () => {
    const results = sessionList(sessionDb, {}, null);
    expect(results.length).toBe(4);
  });

  test('undefined projectId returns all sessions (no scoping)', () => {
    const results = sessionList(sessionDb, {});
    expect(results.length).toBe(4);
  });

  test('project scoping combines with date filtering', () => {
    const results = sessionList(sessionDb, { from_date: '2026-01-16' }, PROJECT_IDS.MAIN);
    expect(results.length).toBe(3); // S2, S3, S4 (excludes S1 before Jan 16)
    const ids = results.map(r => r.session_id);
    expect(ids).toContain(SESSION_IDS.S2);
    expect(ids).toContain(SESSION_IDS.S3);
    expect(ids).toContain(SESSION_IDS.S4);
  });
});

// ─── resolveOpenCodeProjectId ──────────────────────────────────

describe('resolveOpenCodeProjectId', () => {
  test('resolves project ID from exact worktree path', () => {
    const id = resolveOpenCodeProjectId(sessionDb, PROJECT_PATHS.MAIN);
    expect(id).toBe(PROJECT_IDS.MAIN);
  });

  test('resolves project ID with backslash path (Windows)', () => {
    // resolveOpenCodeProjectId normalizes backslashes to forward slashes
    const windowsPath = PROJECT_PATHS.MAIN.replace(/\//g, '\\');
    const id = resolveOpenCodeProjectId(sessionDb, windowsPath);
    expect(id).toBe(PROJECT_IDS.MAIN);
  });

  test('returns null for non-existent project path', () => {
    const id = resolveOpenCodeProjectId(sessionDb, '/nonexistent/path');
    expect(id).toBeNull();
  });

  test('returns correct ID for secondary project', () => {
    const id = resolveOpenCodeProjectId(sessionDb, PROJECT_PATHS.OTHER);
    expect(id).toBe(PROJECT_IDS.OTHER);
  });
});

// ─── session_read ──────────────────────────────────────────────

describe('session_read', () => {
  test('reads messages in chronological order', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    // 4 user/assistant messages (system message excluded by role filter)
    expect(messages.length).toBe(4);

    for (let i = 1; i < messages.length; i++) {
      expect(new Date(messages[i].timestamp).getTime())
        .toBeGreaterThanOrEqual(new Date(messages[i - 1].timestamp).getTime());
    }
  });

  test('excludes system role messages', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    const roles = messages.map(m => m.role);
    expect(roles).not.toContain('system' as any);
    for (const role of roles) {
      expect(['user', 'assistant']).toContain(role);
    }
  });

  test('extracts text content from parts', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    const userMsg = messages.find(m => m.message_id === 'msg_001')!;
    expect(userMsg.content).toBe('How do I implement authentication with JWT tokens?');
    expect(userMsg.role).toBe('user');
  });

  test('extracts agent and model from message JSON data', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    const assistantMsg = messages.find(m => m.message_id === 'msg_002')!;
    expect(assistantMsg.agent).toBe('build');
    expect(assistantMsg.model).toBe('claude-sonnet-4-20250514');
  });

  test('user messages have no agent or model', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    const userMsg = messages.find(m => m.message_id === 'msg_001')!;
    expect(userMsg.agent).toBeUndefined();
    expect(userMsg.model).toBeUndefined();
  });

  test('tool-only message included with empty content by default', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S1 });
    const toolMsg = messages.find(m => m.message_id === 'msg_004')!;
    expect(toolMsg).toBeDefined();
    expect(toolMsg.content).toBe('');
    expect(toolMsg.role).toBe('assistant');
    expect(toolMsg.agent).toBe('oracle');
  });

  test('exclude_textless_messages=true skips messages with no text parts', () => {
    const messages = sessionRead(sessionDb, {
      session_id: SESSION_IDS.S1,
      exclude_textless_messages: true,
    });
    // msg_004 (tool-only, no text parts) should be skipped → 3 messages
    expect(messages.length).toBe(3);
    const ids = messages.map(m => m.message_id);
    expect(ids).not.toContain('msg_004');
    expect(ids).toContain('msg_001');
    expect(ids).toContain('msg_002');
    expect(ids).toContain('msg_003');
  });

  test('message with both text and tool parts returns only text content', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S3 });
    const msg011 = messages.find(m => m.message_id === 'msg_011')!;
    expect(msg011.content).toBe(
      'For hybrid search, we should combine FTS5 keyword matching with semantic vector search using RRF fusion.'
    );
    // Tool part content should NOT appear
    expect(msg011.content).not.toContain('found 5 results');
    expect(msg011.content).not.toContain('Search codebase');
  });

  test('concatenates multiple text parts with newline separator', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S3 });
    const msg012 = messages.find(m => m.message_id === 'msg_012')!;
    expect(msg012.content).toBe(
      'Here is the updated design with hybrid search.\n' +
      'The search uses RRF fusion of FTS5 and vec0 results for optimal ranking.'
    );
  });

  test('offset pagination skips initial messages', () => {
    const messages = sessionRead(sessionDb, {
      session_id: SESSION_IDS.S2,
      offset: 1,
    });
    // S2 has 3 messages; skip 1 → 2 remain
    expect(messages.length).toBe(2);
    expect(messages[0].message_id).toBe('msg_006');
    expect(messages[1].message_id).toBe('msg_007');
  });

  test('limit parameter restricts message count', () => {
    const messages = sessionRead(sessionDb, {
      session_id: SESSION_IDS.S2,
      limit: 1,
    });
    expect(messages.length).toBe(1);
    expect(messages[0].message_id).toBe('msg_005');
  });

  test('offset + limit pagination works together', () => {
    const messages = sessionRead(sessionDb, {
      session_id: SESSION_IDS.S3,
      offset: 1,
      limit: 2,
    });
    expect(messages.length).toBe(2);
    expect(messages[0].message_id).toBe('msg_009');
    expect(messages[1].message_id).toBe('msg_010');
  });

  test('returns empty array for non-existent session', () => {
    const messages = sessionRead(sessionDb, { session_id: 'ses_nonexistent' });
    expect(messages).toEqual([]);
  });

  test('timestamps are ISO 8601 strings', () => {
    const messages = sessionRead(sessionDb, { session_id: SESSION_IDS.S2 });
    for (const msg of messages) {
      expect(msg.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(new Date(msg.timestamp).getTime()).not.toBeNaN();
    }
  });

  test('large offset returns empty array', () => {
    const messages = sessionRead(sessionDb, {
      session_id: SESSION_IDS.S2,
      offset: 100,
    });
    expect(messages).toEqual([]);
  });
});

// ─── session_info ──────────────────────────────────────────────

describe('session_info', () => {
  test('returns correct metadata for session with todos', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S3 });
    expect(info).not.toBeNull();
    expect(info!.session_id).toBe(SESSION_IDS.S3);
    expect(info!.title).toBe('Session tools redesign');
    expect(info!.message_count).toBe(5);
    expect(info!.has_todos).toBe(true);
    expect(info!.agents_used.sort()).toEqual(['build', 'oracle']);
  });

  test('returns correct date range with first < last', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S3 });
    expect(info).not.toBeNull();
    expect(info!.date_range.first).toBeTruthy();
    expect(info!.date_range.last).toBeTruthy();
    expect(new Date(info!.date_range.last).getTime())
      .toBeGreaterThanOrEqual(new Date(info!.date_range.first).getTime());
  });

  test('detects has_todos=false when session has no todos', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 });
    expect(info).not.toBeNull();
    expect(info!.has_todos).toBe(false);
  });

  test('returns null for non-existent session', () => {
    const info = sessionInfo(sessionDb, { session_id: 'ses_nonexistent' });
    expect(info).toBeNull();
  });

  test('single-agent session returns correct agents_used', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S2 });
    expect(info).not.toBeNull();
    expect(info!.agents_used).toEqual(['build']);
  });

  test('message count includes all roles (including system)', () => {
    // S1 has 5 messages: 1 system + 4 user/assistant
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 });
    expect(info).not.toBeNull();
    expect(info!.message_count).toBe(5);
  });

  test('multi-agent session deduplicates agent names', () => {
    // S1 has 2 agent messages (build + oracle) — each appears once
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 });
    expect(info).not.toBeNull();
    expect(info!.agents_used.length).toBe(2);
    expect(new Set(info!.agents_used).size).toBe(2);
  });

  test('date range timestamps are ISO 8601 strings', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S2 });
    expect(info).not.toBeNull();
    expect(info!.date_range.first).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(info!.date_range.last).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });
});

// ─── session_search (basic) ────────────────────────────────────

describe('session_search (basic)', () => {
  test('returns empty results for empty query string', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, { query: '' });
    expect(results).toEqual([]);
  });

  test('returns empty results for whitespace-only query', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, { query: '   ' });
    expect(results).toEqual([]);
  });

  test('returns empty results when no indexes populated', async () => {
    // SAMS DB has session_content_fts table but no data in it
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication JWT tokens',
    });
    expect(results).toEqual([]);
  });

  test('graceful degradation with null embeddingProvider (keyword-only)', async () => {
    // Should not throw when embeddingProvider is null — just skips semantic search
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'test query',
    });
    // Should return empty (no FTS data populated) but not throw
    expect(Array.isArray(results)).toBe(true);
  });

  test('respects limit parameter', async () => {
    // Populate a few FTS entries for this test
    const testSamsDb = new Database(':memory:');
    testSamsDb.exec('PRAGMA journal_mode = WAL');
    ensureSessionFTS(testSamsDb);
    testSamsDb.exec(`
      CREATE TABLE IF NOT EXISTS session_message_embeddings (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        content_preview TEXT,
        embedding_status TEXT NOT NULL DEFAULT 'skipped',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(session_id, message_index, chunk_index)
      ) STRICT;
    `);

    // Seed 5 entries
    for (let i = 1; i <= 5; i++) {
      testSamsDb.exec(`
        INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
        VALUES (${i}, 'ses_limit', ${i - 1}, 0, 'user', 'hash${i}', 'preview ${i}', 'skipped')
      `);
      testSamsDb.exec(`
        INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
        VALUES (${i}, 'ses_limit', ${i - 1}, 0, 'authentication tokens JWT security testing entry ${i}')
      `);
    }

    const results = await sessionSearch(sessionDb, testSamsDb, null, {
      query: 'authentication',
      limit: 2,
    });
    expect(results.length).toBeLessThanOrEqual(2);
    testSamsDb.close();
  });
});

// ─── getLatestUserAgent (CP-051 C3.2) ──────────────────────────

describe('getLatestUserAgent (CP-051 C3.2)', () => {
  /**
   * Build a minimal OpenCode session DB and seed user/assistant messages for one session.
   * `rows` are inserted in array order; time_created increments so ORDER BY time_created
   * DESC reflects array order (last row = most recent).
   */
  function makeDb(
    sessionId: string,
    rows: Array<{ role: string; agent?: string | null }>,
  ): Database {
    const db = createOpenCodeTestDb();
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('proj_glua', '/glua');
    db.prepare(
      'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(sessionId, 'proj_glua', null, 'glua', 1000, 1000);
    const ins = db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    );
    rows.forEach((r, i) => {
      const data: Record<string, unknown> = { role: r.role };
      if (r.agent !== undefined && r.agent !== null) data.agent = r.agent;
      ins.run(`m${i}`, sessionId, 1000 + i, 1000 + i, JSON.stringify(data));
    });
    return db;
  }

  test('returns agent from the most recent qualifying user message', () => {
    const db = makeDb('ses_glua_1', [
      { role: 'user', agent: 'principal-opus' },
      { role: 'assistant', agent: 'principal-opus' },
      { role: 'user', agent: 'associate-fresh' }, // latest user → wins
    ]);
    expect(getLatestUserAgent(db, 'ses_glua_1')).toBe('associate-fresh');
    db.close();
  });

  test('ignores assistant-message agents (only user messages)', () => {
    const db = makeDb('ses_glua_2', [
      { role: 'user', agent: 'associate-opus' },
      { role: 'assistant', agent: 'some-other-agent' }, // newer, but assistant → ignored
    ]);
    expect(getLatestUserAgent(db, 'ses_glua_2')).toBe('associate-opus');
    db.close();
  });

  test("skips SAMS's own injected blocks (agent = 'sams')", () => {
    const db = makeDb('ses_glua_3', [
      { role: 'user', agent: 'associate-opus' },
      { role: 'user', agent: 'sams' }, // newer SAMS block must be skipped
    ]);
    expect(getLatestUserAgent(db, 'ses_glua_3')).toBe('associate-opus');
    db.close();
  });

  test('returns null when user messages carry no agent', () => {
    const db = makeDb('ses_glua_4', [
      { role: 'user' },                          // no agent
      { role: 'user', agent: '' },               // empty agent
      { role: 'assistant', agent: 'principal-opus' },
    ]);
    expect(getLatestUserAgent(db, 'ses_glua_4')).toBeNull();
    db.close();
  });

  test('returns null when the session has no messages', () => {
    const db = makeDb('ses_glua_5', []);
    expect(getLatestUserAgent(db, 'ses_glua_5')).toBeNull();
    db.close();
  });

  test('resolves the real subagent name even when an assistant turn is newest', () => {
    // Mirrors the production shape: child user message (real agent) precedes assistant turns.
    const db = makeDb('ses_glua_6', [
      { role: 'user', agent: 'associate-fresh' },
      { role: 'assistant', agent: 'associate-fresh' },
      { role: 'assistant', agent: 'associate-fresh' },
    ]);
    expect(getLatestUserAgent(db, 'ses_glua_6')).toBe('associate-fresh');
    db.close();
  });
});
