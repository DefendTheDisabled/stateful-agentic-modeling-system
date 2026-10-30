/**
 * Session Test Helpers — OpenCode DB mock + SAMS session setup.
 *
 * Provides:
 * - createOpenCodeTestDb(): In-memory SQLite with OpenCode schema
 * - seedOpenCodeData(): 3 sessions with messages, parts, todos
 * - ensureSessionFTS(): Creates session_content_fts if missing
 * - Test data constants (timestamps, session IDs, expected values)
 */

import { Database } from 'bun:sqlite';
import {
  bindSessionSource,
  certifySession,
  directoryKey,
  SessionOwnership,
} from '../../src/session/session-directory.js';

// ─── OpenCode DB Schema ────────────────────────────────────────

/**
 * CP-stm-094 E: session ownership is the session's absolute directory, not its repository ID.
 * Test projects therefore need platform-absolute directories (a drive path on Windows).
 */
export const PROJECT_DIRS = process.platform === 'win32'
  ? { MAIN: 'C:\\test\\project\\main', OTHER: 'C:\\test\\project\\other' } as const
  : { MAIN: '/test/project/main', OTHER: '/test/project/other' } as const;

/** The synthetic session-store path test OpenCode databases are bound to (the producer tag). */
export const TEST_SOURCE_PATH = process.platform === 'win32'
  ? 'C:\\test\\opencode\\opencode.db'
  : '/test/opencode/opencode.db';
export const TEST_SOURCE_KEY = directoryKey(TEST_SOURCE_PATH)!;

/**
 * Fixture default, documented: OpenCode always records a session's directory. A test session
 * inserted without one takes its test project's directory, so tests written against repository
 * IDs keep their meaning (MAIN sessions live in MAIN's directory). Tests about directory scope
 * set `directory` explicitly; unknown project IDs keep the empty (unsupported) directory.
 */
function directoryDefaultTrigger(): string {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return `
CREATE TRIGGER session_directory_fixture_default AFTER INSERT ON session
WHEN NEW.directory = ''
BEGIN
  UPDATE session SET directory = CASE NEW.project_id
    WHEN 'proj_test' THEN ${quote(PROJECT_DIRS.MAIN)}
    WHEN 'proj_other' THEN ${quote(PROJECT_DIRS.OTHER)}
    ELSE '' END
  WHERE id = NEW.id;
END;
`;
}

/** The ownership a test project at `projectPath` would build: current directory, test source. */
export function testOwnership(
  projectPath: string = PROJECT_DIRS.MAIN,
  options?: { sourceKey?: string | null; projectUuid?: string | null; federation?: Database | null },
): SessionOwnership {
  return new SessionOwnership({
    projectPath,
    sourceKey: options?.sourceKey === undefined ? TEST_SOURCE_KEY : options.sourceKey,
    projectUuid: () => options?.projectUuid ?? null,
    federation: () => options?.federation ?? null,
  });
}

/**
 * Certify sessions as this test database's own (for tests that seed index rows directly rather
 * than through the indexer). Defaults to every session that has index rows.
 */
export function certifyTestSessions(
  samsDb: Database,
  sessionIds?: readonly string[],
  directory: string = PROJECT_DIRS.MAIN,
): void {
  const key = directoryKey(directory)!;
  const ids = sessionIds ?? samsDb.query<{ session_id: string }, []>(
    'SELECT DISTINCT session_id FROM session_message_embeddings',
  ).all().map(r => r.session_id);
  for (const id of ids) certifySession(samsDb, id, key, TEST_SOURCE_KEY);
}

const OPENCODE_SCHEMA = `
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL
);

CREATE TABLE session (
  id TEXT PRIMARY KEY,
  directory TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL REFERENCES project(id),
  parent_id TEXT,
  title TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL
);

CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE todo (
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  position INTEGER NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
`;

// ─── Constants ─────────────────────────────────────────────────

/** 1 minute in milliseconds */
export const MIN = 60 * 1000;

/** Base timestamps (Unix ms) for test sessions */
export const JAN_15_10AM = new Date('2026-01-15T10:00:00Z').getTime();
export const JAN_16_14PM = new Date('2026-01-16T14:00:00Z').getTime();
export const JAN_17_09AM = new Date('2026-01-17T09:00:00Z').getTime();

/** Canonical project IDs (OpenCode internal format) */
export const PROJECT_IDS = {
  MAIN: 'proj_test',
  OTHER: 'proj_other',
} as const;

/**
 * Project worktree paths (resolveOpenCodeProjectId, federation fixtures). CP-stm-094 E: the same
 * platform-absolute directories sessions are recorded in, as OpenCode records them.
 */
export const PROJECT_PATHS = PROJECT_DIRS;

/** Canonical session IDs */
export const SESSION_IDS = {
  S1: 'ses_test_001',
  S2: 'ses_test_002',
  S3: 'ses_test_003',
  /** Delegated session (parent_id = S1) — CP-037 */
  S4: 'ses_test_004',
} as const;

/** Timestamp for delegated session S4 */
export const JAN_18_11AM = new Date('2026-01-18T11:00:00Z').getTime();

// ─── Functions ─────────────────────────────────────────────────

/**
 * Create an in-memory SQLite database mimicking OpenCode's session DB schema.
 * Tables: session, message, part, todo.
 */
export function createOpenCodeTestDb(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(OPENCODE_SCHEMA);
  db.exec(directoryDefaultTrigger());
  bindSessionSource(db, TEST_SOURCE_PATH);
  return db;
}

/**
 * Seed the OpenCode test database with 3 sessions, messages, parts, and todos.
 *
 * Session 1 (ses_test_001): "Auth System Exploration" — 5 messages (1 system + 4 user/assistant)
 *   - msg_s01: system — "You are a helpful assistant"
 *   - msg_001: user — JWT auth question
 *   - msg_002: assistant (build) — JWT implementation
 *   - msg_003: user — refresh token question
 *   - msg_004: assistant (oracle) — tool-only (no text parts)
 *   Agents: build, oracle | No todos
 *
 * Session 2 (ses_test_002): "Fix auth bug" — 3 messages
 *   - msg_005: user — 401 bug report
 *   - msg_006: assistant (build) — fix explanation
 *   - msg_007: user — confirmation
 *   Agents: build | No todos
 *
 * Session 3 (ses_test_003): "Session tools redesign" — 5 messages
 *   - msg_008: user — redesign request
 *   - msg_009: assistant (build) — session list plan
 *   - msg_010: user — search request
 *   - msg_011: assistant (oracle) — hybrid search (text + tool part)
 *   - msg_012: assistant (build) — 2 text parts (tests concatenation)
 *   Agents: build, oracle | 2 todos
 */
export function seedOpenCodeData(
  db: Database,
  options?: {
    /**
     * Seed `msg_s01`, a `system`-role message. Default true: the session_read/session_list
     * tests use it to prove role filtering. OpenCode's message union has only `user` and
     * `assistant` (CP-stm-086 E14), and SAMS session-index positions count every message row
     * (CP-stm-086 D2), so index-position tests seed without it.
     */
    includeSystemMessage?: boolean;
  },
): void {
  const includeSystemMessage = options?.includeSystemMessage ?? true;
  // ─── Projects ─────────────────────────────────────────────
  const insertProject = db.prepare(
    'INSERT INTO project (id, worktree) VALUES (?, ?)'
  );
  insertProject.run(PROJECT_IDS.MAIN, PROJECT_PATHS.MAIN);
  insertProject.run(PROJECT_IDS.OTHER, PROJECT_PATHS.OTHER);

  // ─── Sessions ──────────────────────────────────────────────
  const insertSession = db.prepare(
    'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insertSession.run(SESSION_IDS.S1, PROJECT_IDS.MAIN, null, 'Auth System Exploration', JAN_15_10AM, JAN_15_10AM + 15 * MIN);
  insertSession.run(SESSION_IDS.S2, PROJECT_IDS.MAIN, null, 'Fix auth bug', JAN_16_14PM, JAN_16_14PM + 10 * MIN);
  insertSession.run(SESSION_IDS.S3, PROJECT_IDS.MAIN, null, 'Session tools redesign', JAN_17_09AM, JAN_17_09AM + 20 * MIN);
  // CP-037: Delegated session (parent_id = S1)
  insertSession.run(SESSION_IDS.S4, PROJECT_IDS.MAIN, SESSION_IDS.S1, 'Delegated auth analysis', JAN_18_11AM, JAN_18_11AM + 5 * MIN);

  // ─── Messages ──────────────────────────────────────────────
  const insertMsg = db.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
  );

  // Session 1: 5 messages (1 system + 4 user/assistant)
  if (includeSystemMessage) {
    insertMsg.run('msg_s01', SESSION_IDS.S1, JAN_15_10AM - MIN, JAN_15_10AM - MIN,
      JSON.stringify({ role: 'system' }));
  }
  insertMsg.run('msg_001', SESSION_IDS.S1, JAN_15_10AM, JAN_15_10AM,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_002', SESSION_IDS.S1, JAN_15_10AM + 5 * MIN, JAN_15_10AM + 5 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'build', modelID: 'claude-sonnet-4-20250514' }));
  insertMsg.run('msg_003', SESSION_IDS.S1, JAN_15_10AM + 10 * MIN, JAN_15_10AM + 10 * MIN,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_004', SESSION_IDS.S1, JAN_15_10AM + 15 * MIN, JAN_15_10AM + 15 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'oracle', modelID: 'claude-opus-4-20250514' }));

  // Session 2: 3 messages
  insertMsg.run('msg_005', SESSION_IDS.S2, JAN_16_14PM, JAN_16_14PM,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_006', SESSION_IDS.S2, JAN_16_14PM + 5 * MIN, JAN_16_14PM + 5 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'build', modelID: 'claude-sonnet-4-20250514' }));
  insertMsg.run('msg_007', SESSION_IDS.S2, JAN_16_14PM + 10 * MIN, JAN_16_14PM + 10 * MIN,
    JSON.stringify({ role: 'user' }));

  // Session 3: 5 messages
  insertMsg.run('msg_008', SESSION_IDS.S3, JAN_17_09AM, JAN_17_09AM,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_009', SESSION_IDS.S3, JAN_17_09AM + 5 * MIN, JAN_17_09AM + 5 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'build', modelID: 'claude-sonnet-4-20250514' }));
  insertMsg.run('msg_010', SESSION_IDS.S3, JAN_17_09AM + 10 * MIN, JAN_17_09AM + 10 * MIN,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_011', SESSION_IDS.S3, JAN_17_09AM + 15 * MIN, JAN_17_09AM + 15 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'oracle', modelID: 'claude-opus-4-20250514' }));
  insertMsg.run('msg_012', SESSION_IDS.S3, JAN_17_09AM + 20 * MIN, JAN_17_09AM + 20 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'build', modelID: 'claude-sonnet-4-20250514' }));

  // Session 4 (delegated): 2 messages
  insertMsg.run('msg_013', SESSION_IDS.S4, JAN_18_11AM, JAN_18_11AM,
    JSON.stringify({ role: 'user' }));
  insertMsg.run('msg_014', SESSION_IDS.S4, JAN_18_11AM + 5 * MIN, JAN_18_11AM + 5 * MIN,
    JSON.stringify({ role: 'assistant', agent: 'oracle', modelID: 'claude-opus-4-20250514' }));

  // ─── Parts ─────────────────────────────────────────────────
  const insertPart = db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
  );

  // System message part (should never appear in sessionRead results)
  if (includeSystemMessage) {
    insertPart.run('part_s01', 'msg_s01', SESSION_IDS.S1, JAN_15_10AM - MIN, JAN_15_10AM - MIN,
      JSON.stringify({ type: 'text', text: 'You are a helpful assistant.' }));
  }

  // Session 1 parts
  insertPart.run('part_001', 'msg_001', SESSION_IDS.S1, JAN_15_10AM, JAN_15_10AM,
    JSON.stringify({ type: 'text', text: 'How do I implement authentication with JWT tokens?' }));
  insertPart.run('part_002', 'msg_002', SESSION_IDS.S1, JAN_15_10AM + 5 * MIN, JAN_15_10AM + 5 * MIN,
    JSON.stringify({ type: 'text', text: 'Here is how to implement JWT authentication. First, install the jsonwebtoken package. Then create a middleware function that verifies the token on each request.' }));
  insertPart.run('part_003', 'msg_003', SESSION_IDS.S1, JAN_15_10AM + 10 * MIN, JAN_15_10AM + 10 * MIN,
    JSON.stringify({ type: 'text', text: 'Can you add refresh token support?' }));
  // msg_004: tool-only (no text part) — tests exclude_textless_messages
  insertPart.run('part_004', 'msg_004', SESSION_IDS.S1, JAN_15_10AM + 15 * MIN, JAN_15_10AM + 15 * MIN,
    JSON.stringify({
      type: 'tool', tool: 'bash',
      state: { status: 'completed', input: { command: 'npm install jsonwebtoken' },
        output: 'added 1 package', title: 'Install packages', metadata: {}, time: { start: 0, end: 1 } },
    }));

  // Session 2 parts
  insertPart.run('part_005', 'msg_005', SESSION_IDS.S2, JAN_16_14PM, JAN_16_14PM,
    JSON.stringify({ type: 'text', text: 'The auth endpoint returns 401 for valid tokens. I checked the token and it seems correct.' }));
  insertPart.run('part_006', 'msg_006', SESSION_IDS.S2, JAN_16_14PM + 5 * MIN, JAN_16_14PM + 5 * MIN,
    JSON.stringify({ type: 'text', text: 'The issue is with the token validation middleware. The secret key is not being loaded from environment variables correctly.' }));
  insertPart.run('part_007', 'msg_007', SESSION_IDS.S2, JAN_16_14PM + 10 * MIN, JAN_16_14PM + 10 * MIN,
    JSON.stringify({ type: 'text', text: 'That fixed it, thanks!' }));

  // Session 3 parts
  insertPart.run('part_008', 'msg_008', SESSION_IDS.S3, JAN_17_09AM, JAN_17_09AM,
    JSON.stringify({ type: 'text', text: 'Let us redesign the session tools for better search capabilities.' }));
  insertPart.run('part_009', 'msg_009', SESSION_IDS.S3, JAN_17_09AM + 5 * MIN, JAN_17_09AM + 5 * MIN,
    JSON.stringify({ type: 'text', text: 'I will start by implementing the session list endpoint with filtering and pagination support.' }));
  insertPart.run('part_010', 'msg_010', SESSION_IDS.S3, JAN_17_09AM + 10 * MIN, JAN_17_09AM + 10 * MIN,
    JSON.stringify({ type: 'text', text: 'Add hybrid search capabilities using FTS5 and vector embeddings too.' }));
  // msg_011: text part + tool part (mixed)
  insertPart.run('part_011a', 'msg_011', SESSION_IDS.S3, JAN_17_09AM + 15 * MIN, JAN_17_09AM + 15 * MIN,
    JSON.stringify({ type: 'text', text: 'For hybrid search, we should combine FTS5 keyword matching with semantic vector search using RRF fusion.' }));
  insertPart.run('part_011b', 'msg_011', SESSION_IDS.S3, JAN_17_09AM + 15 * MIN, JAN_17_09AM + 15 * MIN,
    JSON.stringify({
      type: 'tool', tool: 'search',
      state: { status: 'completed', input: {}, output: 'found 5 results',
        title: 'Search codebase', metadata: {}, time: { start: 0, end: 1 } },
    }));
  // msg_012: two text parts (tests concatenation)
  insertPart.run('part_012a', 'msg_012', SESSION_IDS.S3, JAN_17_09AM + 20 * MIN, JAN_17_09AM + 20 * MIN,
    JSON.stringify({ type: 'text', text: 'Here is the updated design with hybrid search.' }));
  insertPart.run('part_012b', 'msg_012', SESSION_IDS.S3, JAN_17_09AM + 20 * MIN, JAN_17_09AM + 20 * MIN,
    JSON.stringify({ type: 'text', text: 'The search uses RRF fusion of FTS5 and vec0 results for optimal ranking.' }));

  // Session 4 parts (delegated session)
  insertPart.run('part_013', 'msg_013', SESSION_IDS.S4, JAN_18_11AM, JAN_18_11AM,
    JSON.stringify({ type: 'text', text: 'Analyze the JWT implementation for security issues.' }));
  insertPart.run('part_014', 'msg_014', SESSION_IDS.S4, JAN_18_11AM + 5 * MIN, JAN_18_11AM + 5 * MIN,
    JSON.stringify({ type: 'text', text: 'The JWT implementation has a timing vulnerability in token comparison.' }));

  // ─── Todos (only for session 3) ────────────────────────────
  const insertTodo = db.prepare(
    'INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insertTodo.run(SESSION_IDS.S3, 'Implement session list', 'completed', 'high', 0,
    JAN_17_09AM, JAN_17_09AM + 10 * MIN);
  insertTodo.run(SESSION_IDS.S3, 'Add search support', 'open', 'medium', 1,
    JAN_17_09AM + 5 * MIN, JAN_17_09AM + 15 * MIN);
}

/**
 * Ensure session_content_fts exists in SAMS DB.
 * FTS5 is built into bun:sqlite but the table is only created by applyVecSchema()
 * which requires vec0 extension. This function creates it independently.
 *
 * @returns true if the table exists or was created, false if FTS5 unavailable
 */
export function ensureSessionFTS(db: Database): boolean {
  try {
    const existing = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_content_fts'"
    ).get();
    if (existing) return true;

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS session_content_fts USING fts5(
          session_id UNINDEXED,
          message_id UNINDEXED,
          chunk_index UNINDEXED,
          content,
          tokenize='porter unicode61'
      );
    `);
    return true;
  } catch {
    return false;
  }
}

// ─── V2 session_message table (S3 liveness tests) ──────────────

/**
 * Add the V2 `session_message` table to a test opencode.db. DDL mirrors the
 * migration generated schema (`database/schema.gen.ts:170`). No FK constraint is
 * declared so tests can seed rows for arbitrary session ids — the S3 detector
 * compares a table-global MAX(time_created), so session identity is irrelevant.
 */
export function addV2MessageTable(db: Database): void {
  db.exec(`
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
}

/**
 * Insert one V2 `session_message` row with an explicit `time_created` (Unix ms).
 * Tests only compare MAX(time_created), so id/type/seq default sensibly.
 */
export function seedV2Message(
  db: Database,
  sessionId: string,
  timeCreated: number,
  opts?: { id?: string; type?: string; seq?: number },
): void {
  db.prepare(
    'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    opts?.id ?? `smsg_${sessionId}_${timeCreated}`,
    sessionId,
    opts?.type ?? 'assistant',
    opts?.seq ?? 1,
    timeCreated,
    timeCreated,
    JSON.stringify({ text: 'v2 message' }),
  );
}
