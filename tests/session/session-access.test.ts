/**
 * Session Access Layer — Core Tool Tests (§5.8)
 *
 * Tests: sessionList, sessionRead, sessionSearch (basic), sessionInfo
 * Uses in-memory OpenCode DB with seeded test data.
 * Detailed RRF fusion tests are in session-search-fusion.test.ts.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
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
  PROJECT_DIRS,
  testOwnership,
  certifyTestSessions,
} from './session-test-helpers.js';
import { SESSION_INDEX_DIRECTORIES_DDL } from '../../src/session/session-directory.js';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ─── Align-B: resolveOpenCodeDbPath honors OPENCODE_DB ─────────
describe('resolveOpenCodeDbPath (Align-B: OPENCODE_DB override)', () => {
  test('returns OPENCODE_DB verbatim when set (absolute override)', () => {
    expect(resolveOpenCodeDbPath({
      OPENCODE_DB: 'C:/staging/opencode-migration.db',
      XDG_DATA_HOME: 'C:/data-home',
    })).toBe('C:/staging/opencode-migration.db');
  });

  test('OPENCODE_DB takes precedence over XDG_DATA_HOME', () => {
    expect(resolveOpenCodeDbPath({
      OPENCODE_DB: '/abs/migration.db',
      XDG_DATA_HOME: '/xdg',
    })).toBe('/abs/migration.db');
  });

  test('falls back to {XDG_DATA_HOME}/opencode/opencode.db when OPENCODE_DB unset', () => {
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '/xdg-root' }))
      .toBe(join('/xdg-root', 'opencode', 'opencode.db'));
  });

  test('CP-stm-092 P6: without XDG_DATA_HOME (or with it empty) the host rule <home>/.local/share applies on every platform', () => {
    const expected = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
    expect(resolveOpenCodeDbPath({})).toBe(expected);
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '' })).toBe(expected);
    expect(resolveOpenCodeDbPath({ LOCALAPPDATA: 'C:/Users/u/AppData/Local', HOME: '/ignored' })).toBe(expected);
  });

  test('ignores whitespace-only OPENCODE_DB and falls back to XDG', () => {
    expect(resolveOpenCodeDbPath({ OPENCODE_DB: '   ', XDG_DATA_HOME: '/xdg-root' }))
      .toBe(join('/xdg-root', 'opencode', 'opencode.db'));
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

  // ─── Directory scope (CP-stm-094 E4, replacing CP-040's repository ID) ─────

  test('current scope lists the sessions recorded in the project directory', () => {
    const results = sessionList(sessionDb, {}, { ownership: testOwnership(), ownIds: [] });
    // All 4 test sessions are recorded in MAIN's directory (3 direct + 1 delegated)
    expect(results.length).toBe(4);
  });

  test('a directory with no sessions lists nothing', () => {
    const results = sessionList(sessionDb, {}, { ownership: testOwnership(PROJECT_DIRS.OTHER), ownIds: [] });
    expect(results.length).toBe(0);
  });

  test('a near-prefix sibling or a descendant of the directory is not the directory', () => {
    expect(sessionList(sessionDb, {}, { ownership: testOwnership(`${PROJECT_DIRS.MAIN}x`), ownIds: [] }).length).toBe(0);
    expect(sessionList(sessionDb, {}, { ownership: testOwnership(join(PROJECT_DIRS.MAIN, 'child')), ownIds: [] }).length).toBe(0);
  });

  test('own-certified ids present in the store are listed even after their directory changed', () => {
    // Directory evidence alone would exclude S1 from OTHER; its certificate in OTHER's database keeps it.
    const scope = { ownership: testOwnership(PROJECT_DIRS.OTHER), ownIds: [SESSION_IDS.S1, 'ses_not_in_this_store'] };
    expect(sessionList(sessionDb, {}, scope).map(r => r.session_id)).toEqual([SESSION_IDS.S1]);
  });

  test('null or undefined scope is the explicit all-host listing', () => {
    expect(sessionList(sessionDb, {}, null).length).toBe(4);
    expect(sessionList(sessionDb, {}).length).toBe(4);
  });

  test('directory scope respects limit after validation', () => {
    const results = sessionList(sessionDb, { limit: 2 }, { ownership: testOwnership(), ownIds: [] });
    expect(results.map(r => r.session_id)).toEqual([SESSION_IDS.S4, SESSION_IDS.S3]);
  });

  // The G-E measurement on a real store found this: a scoped list that stops at its limit left a
  // cached statement mid-iteration, and the next identical call failed with SQLITE_MISUSE.
  test('a scoped list that stops at its limit can be repeated (no statement left mid-iteration)', () => {
    const scope = { ownership: testOwnership(), ownIds: [] };
    for (let i = 0; i < 3; i++) {
      expect(sessionList(sessionDb, { limit: 1 }, scope).map(r => r.session_id)).toEqual([SESSION_IDS.S4]);
    }
    expect(sessionList(sessionDb, { limit: 50 }, scope)).toHaveLength(4);
  });

  test('project scoping combines with date filtering', () => {
    const results = sessionList(sessionDb, { from_date: '2026-01-16' }, { ownership: testOwnership(), ownIds: [] });
    expect(results.length).toBe(3); // S2, S3, S4 (excludes S1 before Jan 16)
    const ids = results.map(r => r.session_id);
    expect(ids).toContain(SESSION_IDS.S2);
    expect(ids).toContain(SESSION_IDS.S3);
    expect(ids).toContain(SESSION_IDS.S4);
  });

  // Bounds are converted to the stored SQLite UTC form before comparison (state-model:890);
  // a value without an offset is UTC.
  test('ISO T, Z and offset forms of from_date select the same sessions as the date alone', () => {
    const expected = sessionList(sessionDb, { from_date: '2026-01-16' }).map(r => r.session_id).sort();
    expect(expected).toEqual([SESSION_IDS.S2, SESSION_IDS.S3, SESSION_IDS.S4].sort());
    for (const from_date of ['2026-01-16T00:00:00', '2026-01-16T00:00:00Z', '2026-01-15T19:00:00-05:00']) {
      expect(sessionList(sessionDb, { from_date }).map(r => r.session_id).sort()).toEqual(expected);
    }
  });

  test('an offset in from_date is converted to UTC', () => {
    // S2's first message is 14:00 UTC, which is 09:00 at UTC-5
    const atStart = sessionList(sessionDb, { from_date: '2026-01-16T09:00:00-05:00' }).map(r => r.session_id);
    expect(atStart).toContain(SESSION_IDS.S2);
    const afterStart = sessionList(sessionDb, { from_date: '2026-01-16T09:01:00-05:00' }).map(r => r.session_id);
    expect(afterStart).not.toContain(SESSION_IDS.S2);
    expect(afterStart).toContain(SESSION_IDS.S3);
  });

  test('a date-only to_date includes that whole day', () => {
    const ids = sessionList(sessionDb, { to_date: '2026-01-16' }).map(r => r.session_id).sort();
    expect(ids).toEqual([SESSION_IDS.S1, SESSION_IDS.S2].sort());
  });

  test('an unparseable bound throws an error naming the parameter', () => {
    expect(() => sessionList(sessionDb, { from_date: 'yesterday' })).toThrow(/from_date/);
    expect(() => sessionList(sessionDb, { to_date: '2026-02-30' })).toThrow(/to_date/);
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

const CP069_SESSION_ID = 'ses_cp069_isolated';

interface Cp069PartFixture {
  id: string;
  data: Record<string, unknown>;
  time?: number;
}

interface Cp069MessageFixture {
  id: string;
  role: string;
  time: number;
  data?: Record<string, unknown>;
  parts?: Cp069PartFixture[];
}

/** Build a local CP-069 fixture without changing the shared S1-S4 seeds. */
function withCp069Session<T>(
  rows: Cp069MessageFixture[],
  run: (db: Database) => T,
): T {
  const db = createOpenCodeTestDb();
  const firstTime = rows[0]?.time ?? 1_000;
  const lastTime = rows.at(-1)?.time ?? firstTime;
  db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)')
    .run('proj_cp069', '/test/cp069');
  db.prepare(
    'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CP069_SESSION_ID, 'proj_cp069', null, 'CP-069 isolated fixture', firstTime, lastTime);

  const insertMessage = db.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
  );
  const insertPart = db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
  );

  for (const row of rows) {
    insertMessage.run(
      row.id,
      CP069_SESSION_ID,
      row.time,
      row.time,
      JSON.stringify({ role: row.role, ...row.data }),
    );
    for (const part of row.parts ?? []) {
      const partTime = part.time ?? row.time;
      insertPart.run(
        part.id,
        row.id,
        CP069_SESSION_ID,
        partTime,
        partTime,
        JSON.stringify(part.data),
      );
    }
  }

  try {
    return run(db);
  } finally {
    db.close();
  }
}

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

  test('shared S1 fixture user without model metadata has no agent or model', () => {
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

describe('session_read CP-069 isolated behavior', () => {
  test('T-1/T-1b: default and false filters preserve content and omit has_synthetic', () => {
    withCp069Session([
      {
        id: 'msg_default_user', role: 'user', time: 1_000,
        data: { model: { modelID: 'expected-user-model' } },
        parts: [
          { id: 'part_default_authored', data: { type: 'text', text: 'caller prose' } },
          { id: 'part_default_file', data: { type: 'text', text: 'file expansion', synthetic: true } },
        ],
      },
      {
        id: 'msg_default_assistant', role: 'assistant', time: 2_000,
        data: { agent: 'build', modelID: 'expected-assistant-model' },
        parts: [{ id: 'part_default_assistant', data: { type: 'text', text: 'assistant reply' } }],
      },
    ], (db) => {
      const baseline = sessionRead(db, { session_id: CP069_SESSION_ID });
      const explicitFalse = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: false,
      });

      const baselineWithoutModel = baseline.map((message) => {
        const copy = { ...message };
        delete copy.model;
        return copy;
      });
      expect(baselineWithoutModel).toEqual([
        {
          message_id: 'msg_default_user',
          role: 'user',
          timestamp: new Date(1_000).toISOString(),
          content: 'caller prose\nfile expansion',
          agent: undefined,
        },
        {
          message_id: 'msg_default_assistant',
          role: 'assistant',
          timestamp: new Date(2_000).toISOString(),
          content: 'assistant reply',
          agent: 'build',
        },
      ]);
      expect(explicitFalse).toEqual(baseline);
      for (const result of [...baseline, ...explicitFalse]) {
        expect(Object.hasOwn(result, 'has_synthetic')).toBe(false);
      }
    });
  });

  test('T-2: role is applied before limit and offset count role-matched source rows', () => {
    withCp069Session([
      { id: 'msg_role_u1', role: 'user', time: 1_000, parts: [{ id: 'part_role_u1', data: { type: 'text', text: 'u1' } }] },
      { id: 'msg_role_a1', role: 'assistant', time: 2_000, parts: [{ id: 'part_role_a1', data: { type: 'text', text: 'a1' } }] },
      { id: 'msg_role_u2', role: 'user', time: 3_000, parts: [{ id: 'part_role_u2', data: { type: 'text', text: 'u2' } }] },
      { id: 'msg_role_a2', role: 'assistant', time: 4_000, parts: [{ id: 'part_role_a2', data: { type: 'text', text: 'a2' } }] },
    ], (db) => {
      expect(sessionRead(db, { session_id: CP069_SESSION_ID }).map(m => m.message_id))
        .toEqual(['msg_role_u1', 'msg_role_a1', 'msg_role_u2', 'msg_role_a2']);
      expect(sessionRead(db, { session_id: CP069_SESSION_ID, role: 'user' }).map(m => m.message_id))
        .toEqual(['msg_role_u1', 'msg_role_u2']);
      expect(sessionRead(db, { session_id: CP069_SESSION_ID, role: 'assistant' }).map(m => m.message_id))
        .toEqual(['msg_role_a1', 'msg_role_a2']);
      expect(sessionRead(db, {
        session_id: CP069_SESSION_ID,
        role: 'user',
        offset: 1,
        limit: 1,
      }).map(m => m.message_id)).toEqual(['msg_role_u2']);
    });
  });

  test('T-3/T-5: strict part filtering preserves mixed prose and reports eligible synthetic text', () => {
    withCp069Session([
      {
        id: 'msg_mixed', role: 'user', time: 1_000,
        parts: [
          { id: 'part_mixed_authored', data: { type: 'text', text: 'keep authored' } },
          { id: 'part_mixed_synthetic', data: { type: 'text', text: 'drop expansion', synthetic: true } },
        ],
      },
      {
        id: 'msg_plain', role: 'user', time: 2_000,
        parts: [{ id: 'part_plain', data: { type: 'text', text: 'keep plain' } }],
      },
    ], (db) => {
      const baseline = sessionRead(db, { session_id: CP069_SESSION_ID });
      expect(baseline[0].content).toBe('keep authored\ndrop expansion');

      const filtered = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: true,
      });
      expect(filtered.map(m => m.content)).toEqual(['keep authored', 'keep plain']);
      expect(filtered.map(m => m.has_synthetic)).toEqual([true, false]);
      expect(filtered.every(m => Object.hasOwn(m, 'has_synthetic'))).toBe(true);
    });
  });

  test('T-4: synthetic-only returned content is empty, then textless filtering omits it', () => {
    withCp069Session([
      {
        id: 'msg_synthetic_only', role: 'user', time: 1_000,
        parts: [{ id: 'part_synthetic_only', data: { type: 'text', text: 'drop me', synthetic: true } }],
      },
      {
        id: 'msg_positive_control', role: 'user', time: 2_000,
        parts: [{ id: 'part_positive_control', data: { type: 'text', text: 'keep me' } }],
      },
    ], (db) => {
      const retainedEmpty = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: true,
      });
      expect(retainedEmpty.map(m => [m.message_id, m.content, m.has_synthetic])).toEqual([
        ['msg_synthetic_only', '', true],
        ['msg_positive_control', 'keep me', false],
      ]);

      const omitted = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: true,
        exclude_textless_messages: true,
      });
      expect(omitted.map(m => m.message_id)).toEqual(['msg_positive_control']);
    });
  });

  test('T-6: objective read keeps non-synthetic user text across realistic producer shapes', () => {
    withCp069Session([
      {
        id: 'msg_objective_mixed', role: 'user', time: 1_000,
        parts: [
          { id: 'part_objective_caller', data: { type: 'text', text: 'caller instruction' } },
          { id: 'part_objective_file', data: { type: 'text', text: 'file expansion', synthetic: true } },
        ],
      },
      { id: 'msg_objective_compaction', role: 'user', time: 2_000, parts: [{ id: 'part_objective_compaction', data: { type: 'text', text: 'compaction continuation', synthetic: true } }] },
      { id: 'msg_objective_task', role: 'user', time: 3_000, parts: [{ id: 'part_objective_task', data: { type: 'text', text: 'ordinary task return', synthetic: true } }] },
      { id: 'msg_objective_closure', role: 'user', time: 4_000, parts: [{ id: 'part_objective_closure', data: { type: 'text', text: 'branch closure', synthetic: true } }] },
      { id: 'msg_objective_followup', role: 'user', time: 5_000, parts: [{ id: 'part_objective_followup', data: { type: 'text', text: 'caller follow-up' } }] },
      { id: 'msg_objective_assistant', role: 'assistant', time: 6_000, parts: [{ id: 'part_objective_assistant', data: { type: 'text', text: 'assistant reply' } }] },
    ], (db) => {
      const filtered = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        role: 'user',
        exclude_synthetic: true,
        exclude_textless_messages: true,
      });
      expect(filtered.map(m => [m.message_id, m.content])).toEqual([
        ['msg_objective_mixed', 'caller instruction'],
        ['msg_objective_followup', 'caller follow-up'],
      ]);
      const joined = filtered.map(m => m.content).join('\n');
      expect(joined).toContain('caller instruction');
      expect(joined).not.toContain('file expansion');
      expect(joined).not.toContain('compaction continuation');
      expect(joined).not.toContain('ordinary task return');
      expect(joined).not.toContain('branch closure');
      expect(joined).not.toContain('assistant reply');
    });
  });

  test('T-7: equal-time read order mirrors the indexer id tie-break fixture', () => {
    const sameTime = 7_000;
    withCp069Session([
      { id: 'msg_cp059_b', role: 'user', time: sameTime, parts: [{ id: 'part_cp059_b_read', data: { type: 'text', text: 'same timestamp B' } }] },
      { id: 'msg_cp059_a', role: 'user', time: sameTime, parts: [{ id: 'part_cp059_a_read', data: { type: 'text', text: 'same timestamp A' } }] },
    ], (db) => {
      expect(sessionRead(db, { session_id: CP069_SESSION_ID }).map(m => m.message_id))
        .toEqual(['msg_cp059_a', 'msg_cp059_b']);
    });
  });

  test('T-8: core raw-role matrix fails closed and non-boolean synthetic input is inert', () => {
    withCp069Session([
      {
        id: 'msg_raw_user', role: 'user', time: 1_000,
        parts: [
          { id: 'part_raw_authored', data: { type: 'text', text: 'authored' } },
          { id: 'part_raw_synthetic', data: { type: 'text', text: 'synthetic', synthetic: true } },
        ],
      },
      { id: 'msg_raw_assistant', role: 'assistant', time: 2_000, parts: [{ id: 'part_raw_assistant', data: { type: 'text', text: 'assistant' } }] },
    ], (db) => {
      expect(sessionRead(db, { session_id: CP069_SESSION_ID }).length).toBe(2);
      expect(sessionRead(db, { session_id: CP069_SESSION_ID, role: 'user' }).map(m => m.message_id))
        .toEqual(['msg_raw_user']);
      expect(sessionRead(db, { session_id: CP069_SESSION_ID, role: 'assistant' }).map(m => m.message_id))
        .toEqual(['msg_raw_assistant']);

      const invalidRoles: unknown[] = [
        null,
        'invalid-role',
        "' OR 1=1 --",
        7,
        ['user'],
        { role: 'user' },
      ];
      for (const role of invalidRoles) {
        expect(sessionRead(db, { session_id: CP069_SESSION_ID, role } as any)).toEqual([]);
      }

      const nonBoolean = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: 'false',
      } as any);
      expect(nonBoolean.find(m => m.message_id === 'msg_raw_user')!.content)
        .toBe('authored\nsynthetic');
      expect(Object.hasOwn(nonBoolean[0], 'has_synthetic')).toBe(false);
    });
  });

  test('T-9: model metadata is selected only from the stored role canonical path', () => {
    withCp069Session([
      {
        id: 'msg_model_user', role: 'user', time: 1_000,
        data: { model: { modelID: 'expected-user' }, modelID: 'wrong-assistant' },
        parts: [{ id: 'part_model_user', data: { type: 'text', text: 'user' } }],
      },
      {
        id: 'msg_model_assistant', role: 'assistant', time: 2_000,
        data: { modelID: 'expected-assistant', model: { modelID: 'wrong-user' } },
        parts: [{ id: 'part_model_assistant', data: { type: 'text', text: 'assistant' } }],
      },
      {
        id: 'msg_model_missing', role: 'user', time: 3_000,
        data: { modelID: 'wrong-only' },
        parts: [{ id: 'part_model_missing', data: { type: 'text', text: 'missing' } }],
      },
    ], (db) => {
      const results = sessionRead(db, { session_id: CP069_SESSION_ID });
      expect(results.find(m => m.message_id === 'msg_model_user')!.model).toBe('expected-user');
      expect(results.find(m => m.message_id === 'msg_model_assistant')!.model).toBe('expected-assistant');
      expect(results.find(m => m.message_id === 'msg_model_missing')!.model).toBeUndefined();
    });
  });

  test('T-12: quiescent message_count upper bound reads more than 100 role rows', () => {
    const rows: Cp069MessageFixture[] = [];
    for (let i = 0; i < 101; i++) {
      const suffix = String(i).padStart(3, '0');
      rows.push({
        id: `msg_bulk_user_${suffix}`,
        role: 'user',
        time: 1_000 + i,
        parts: [{ id: `part_bulk_user_${suffix}`, data: { type: 'text', text: `user ${suffix}` } }],
      });
    }
    rows.push({
      id: 'msg_bulk_assistant', role: 'assistant', time: 2_000,
      parts: [{ id: 'part_bulk_assistant', data: { type: 'text', text: 'assistant control' } }],
    });
    rows.push({
      id: 'msg_bulk_system', role: 'system', time: 2_001,
      parts: [{ id: 'part_bulk_system', data: { type: 'text', text: 'system control' } }],
    });

    withCp069Session(rows, (db) => {
      const defaultPage = sessionRead(db, { session_id: CP069_SESSION_ID, role: 'user' });
      expect(defaultPage.length).toBe(100);

      const info = sessionInfo(db, { session_id: CP069_SESSION_ID });
      expect(info).not.toBeNull();
      expect(info!.message_count).toBe(103);
      const complete = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        role: 'user',
        exclude_synthetic: true,
        exclude_textless_messages: true,
        offset: 0,
        limit: info!.message_count,
      });
      expect(complete.length).toBe(101);
      expect(info!.message_count).toBeGreaterThan(complete.length);
      expect(complete.at(-1)!.message_id).toBe('msg_bulk_user_100');
    });
  });

  test('T-13: an empty filtered page does not imply source exhaustion', () => {
    withCp069Session([
      {
        id: 'msg_page_synthetic', role: 'user', time: 1_000,
        parts: [{ id: 'part_page_synthetic', data: { type: 'text', text: 'drop page', synthetic: true } }],
      },
      {
        id: 'msg_page_later', role: 'user', time: 2_000,
        parts: [{ id: 'part_page_later', data: { type: 'text', text: 'later survives' } }],
      },
    ], (db) => {
      const firstPage = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        role: 'user',
        limit: 1,
        offset: 0,
        exclude_synthetic: true,
        exclude_textless_messages: true,
      });
      const secondPage = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        role: 'user',
        limit: 1,
        offset: 1,
        exclude_synthetic: true,
        exclude_textless_messages: true,
      });
      expect(firstPage).toEqual([]);
      expect(secondPage.map(m => [m.message_id, m.content]))
        .toEqual([['msg_page_later', 'later survives']]);
    });
  });

  test('T-14: empty synthetic text neither contributes content nor sets has_synthetic', () => {
    withCp069Session([
      {
        id: 'msg_empty_synthetic', role: 'user', time: 1_000,
        parts: [
          { id: 'part_empty_synthetic', data: { type: 'text', text: '', synthetic: true } },
          { id: 'part_empty_positive', data: { type: 'text', text: 'surviving text' } },
        ],
      },
    ], (db) => {
      const results = sessionRead(db, {
        session_id: CP069_SESSION_ID,
        exclude_synthetic: true,
        exclude_textless_messages: true,
      });
      expect(results).toHaveLength(1);
      expect(results[0].content).toBe('surviving text');
      expect(results[0].has_synthetic).toBe(false);
    });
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
    testSamsDb.exec(SESSION_INDEX_DIRECTORIES_DDL);
    certifyTestSessions(testSamsDb, ['ses_limit']);

    const results = await sessionSearch(sessionDb, testSamsDb, null, {
      query: 'authentication',
      limit: 2,
    });
    expect(results.length).toBe(2);
    testSamsDb.close();
  });

  test('CP-stm-094 E4: a missing ownership catalog is an error, never an unscoped search', async () => {
    const bare = new Database(':memory:');
    ensureSessionFTS(bare);
    await expect(sessionSearch(sessionDb, bare, null, { query: 'authentication' }))
      .rejects.toThrow(/Session ownership catalog missing/);
    bare.exec('CREATE TABLE session_index_directories (session_id TEXT PRIMARY KEY, directory_key TEXT) STRICT');
    await expect(sessionSearch(sessionDb, bare, null, { query: 'authentication' }))
      .rejects.toThrow(/Session ownership catalog incompatible/);
    bare.close();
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

  test('CP-stm-078 §4.9: skips a newer stored notice; an unmarked record is not skipped', () => {
    const db = makeDb('ses_glua_7', [
      { role: 'user', agent: 'associate-opus' },
      { role: 'user', agent: 'associate-fresh' }, // marked as a notice below
    ]);
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify({ role: 'user', agent: 'associate-fresh', notice: { producer: 'icm', key: 'k1', kind: 'event' } }),
      'm1',
    );
    expect(getLatestUserAgent(db, 'ses_glua_7')).toBe('associate-opus');
    db.close();

    // Confusable control: the same newest record without the marker wins.
    const ctl = makeDb('ses_glua_8', [
      { role: 'user', agent: 'associate-opus' },
      { role: 'user', agent: 'associate-fresh' },
    ]);
    expect(getLatestUserAgent(ctl, 'ses_glua_8')).toBe('associate-fresh');
    ctl.close();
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
