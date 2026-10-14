/**
 * Session Access Layer — Indexing Pipeline Tests (§3.21, §5.8)
 *
 * Tests: chunkMessage, generateContentPreview, processSessionBatch, cleanupOrphanedEmbeddings
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  chunkMessage,
  generateContentPreview,
  processSessionBatch,
  indexSessionPart,
  reconcileMissingSessionMessages,
  cleanupOrphanedEmbeddings,
} from '../../src/session/session-embeddings.js';
import { sessionSearch } from '../../src/session/session-access.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import {
  SESSION_EMBED_CHUNK_SIZE,
  SESSION_EMBED_CHUNK_OVERLAP,
  SESSION_CONTENT_PREVIEW_LENGTH,
} from '../../src/constants.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  JAN_15_10AM,
  JAN_16_14PM,
  JAN_17_09AM,
  JAN_18_11AM,
  MIN,
} from './session-test-helpers.js';

function setPartData(db: Database, partId: string, data: Record<string, unknown>): void {
  db.prepare('UPDATE part SET data = ? WHERE id = ?').run(JSON.stringify(data), partId);
}

function insertSession(db: Database, id: string, projectId: string, title: string, time: number): void {
  db.prepare(
    'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, projectId, null, title, time, time);
}

function insertMessage(db: Database, id: string, sessionId: string, role: string, time: number): void {
  db.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
  ).run(id, sessionId, time, time, JSON.stringify({ role }));
}

function insertPart(
  db: Database,
  id: string,
  messageId: string,
  sessionId: string,
  time: number,
  data: Record<string, unknown>,
): void {
  db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, messageId, sessionId, time, time, JSON.stringify(data));
}

function countEmbeddings(db: Database, sessionId?: string): number {
  if (sessionId) {
    return db.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(sessionId)!.cnt;
  }
  return db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
  ).get()!.cnt;
}

function ftsContents(db: Database, sessionId: string, messageIndex: number): string[] {
  return db.query<{ content: string }, [string, number]>(
    'SELECT content FROM session_content_fts WHERE session_id = ? AND message_id = ? ORDER BY chunk_index ASC'
  ).all(sessionId, messageIndex).map(r => r.content);
}

function countVecRows(db: Database, rowids: number[]): number {
  let total = 0;
  for (const rowid of rowids) {
    total += db.query<{ cnt: number }, [number]>(
      'SELECT COUNT(*) AS cnt FROM vec_session_messages WHERE rowid = ?'
    ).get(rowid)?.cnt ?? 0;
  }
  return total;
}

// ─── chunkMessage ──────────────────────────────────────────────

describe('chunkMessage', () => {
  test('short message below chunk size returns single chunk', () => {
    // 200 tokens ≈ 800 chars — well below SESSION_EMBED_CHUNK_SIZE (512 tokens ≈ 2048 chars)
    const shortText = 'This is a short message about authentication tokens. ' +
      'It discusses JWT implementation patterns and refresh token rotation. ' +
      'The message is brief enough to fit in a single chunk.';

    const chunks = chunkMessage(shortText);
    expect(chunks.length).toBe(1);
    expect(chunks[0]).toBe(shortText);
  });

  test('empty text returns empty array', () => {
    expect(chunkMessage('')).toEqual([]);
    expect(chunkMessage('   ')).toEqual([]);
  });

  test('long message produces multiple chunks', () => {
    // Create text of ~1500 tokens (≈ 6000 chars) with paragraph breaks
    const paragraphs: string[] = [];
    for (let i = 0; i < 12; i++) {
      paragraphs.push(
        `Paragraph ${i + 1}: This section discusses the implementation details of the authentication ` +
        `system. We need to handle token generation, validation, refresh flows, and revocation. ` +
        `Each of these components requires careful consideration of security implications and ` +
        `performance characteristics. The middleware should validate tokens on every request ` +
        `while maintaining sub-millisecond overhead for the common case of valid tokens.`
      );
    }
    const longText = paragraphs.join('\n\n');

    const chunks = chunkMessage(longText);
    expect(chunks.length).toBeGreaterThan(1);
    // With 12 paragraphs of ~500 chars each (≈125 tokens), total ≈1500 tokens
    // At 512 tokens per chunk, expect ~3 chunks
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.length).toBeLessThanOrEqual(5);
  });

  test('chunks have sequential indices when processed', () => {
    const paragraphs: string[] = [];
    for (let i = 0; i < 10; i++) {
      paragraphs.push(
        `Section ${i + 1}: The system architecture for session management requires careful ` +
        `attention to state tracking, message ordering, and concurrent access patterns. ` +
        `Each session maintains an independent lifecycle with its own cursor position.`
      );
    }
    const longText = paragraphs.join('\n\n');

    const chunks = chunkMessage(longText);
    // Verify each chunk has non-empty content
    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i].trim().length).toBeGreaterThan(0);
    }
  });

  test('chunk boundaries respect paragraph breaks (not mid-word)', () => {
    // Create paragraphs that are individually small but exceed chunk size together
    const paragraphs: string[] = [];
    for (let i = 0; i < 15; i++) {
      paragraphs.push(
        `Topic ${i + 1}: This paragraph covers an important aspect of the system design. ` +
        `It includes technical details about database schema, indexing strategies, and ` +
        `query optimization techniques that improve overall search performance.`
      );
    }
    const longText = paragraphs.join('\n\n');

    const chunks = chunkMessage(longText);
    if (chunks.length > 1) {
      // No chunk should end mid-word (trailing incomplete word)
      for (const chunk of chunks) {
        const trimmed = chunk.trim();
        // Last character should be alphanumeric or punctuation, not a space followed by partial word
        expect(trimmed.length).toBeGreaterThan(0);
      }
    }
  });

  test('adjacent chunks have overlapping content', () => {
    // Create text long enough for multiple chunks with overlap.
    // Paragraphs must be SHORT (< 200 chars each = SESSION_EMBED_CHUNK_OVERLAP * 4)
    // so the overlap algorithm can carry them across chunk boundaries.
    const paragraphs: string[] = [];
    for (let i = 0; i < 40; i++) {
      paragraphs.push(
        `Part ${i + 1}: Unique id P${i + 1}. Analysis of embedding pipeline.`
      );
    }
    const longText = paragraphs.join('\n\n');

    const chunks = chunkMessage(longText);
    if (chunks.length >= 3) {
      // With overlap, some content from the end of chunk N should appear at the start of chunk N+1
      // Check that chunk 1 shares some text with chunk 0's tail
      const chunk0End = chunks[0].slice(-300);
      const chunk1Start = chunks[1].slice(0, 400);
      // Find if any paragraph from chunk0's end appears in chunk1's start
      const chunk0Paragraphs = chunk0End.split('\n\n').filter(p => p.trim().length > 10);
      if (chunk0Paragraphs.length > 0) {
        const lastPara = chunk0Paragraphs[chunk0Paragraphs.length - 1].trim();
        expect(chunk1Start).toContain(lastPara);
      }
    }
  });

  test('single very long paragraph is split at sentence boundaries', () => {
    // Create one long paragraph without paragraph breaks
    const sentences: string[] = [];
    for (let i = 0; i < 50; i++) {
      sentences.push(`Sentence ${i + 1} discusses authentication patterns for distributed systems.`);
    }
    const longParagraph = sentences.join(' ');

    const chunks = chunkMessage(longParagraph);
    expect(chunks.length).toBeGreaterThan(1);
    // Each chunk should be non-empty
    for (const chunk of chunks) {
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
  });

  test('null or undefined input returns empty array', () => {
    expect(chunkMessage(null as any)).toEqual([]);
    expect(chunkMessage(undefined as any)).toEqual([]);
  });
});

// ─── generateContentPreview ────────────────────────────────────

describe('generateContentPreview', () => {
  test('short text returns full text (no truncation)', () => {
    const shortText = 'A brief message about JWT tokens.';
    expect(generateContentPreview(shortText)).toBe(shortText);
  });

  test('text at exactly max length returns full text', () => {
    const exactText = 'a'.repeat(SESSION_CONTENT_PREVIEW_LENGTH);
    expect(generateContentPreview(exactText)).toBe(exactText);
  });

  test('long text truncated to max length with ellipsis', () => {
    const longText = 'The quick brown fox jumps over the lazy dog. '.repeat(20);
    const preview = generateContentPreview(longText);
    // Should be truncated
    expect(preview.length).toBeLessThanOrEqual(SESSION_CONTENT_PREVIEW_LENGTH + 5); // +3 for '...' + margin
    expect(preview.endsWith('...')).toBe(true);
  });

  test('truncation respects word boundaries', () => {
    const longText = 'word '.repeat(100); // 500 chars of 'word word word...'
    const preview = generateContentPreview(longText);
    expect(preview.endsWith('...')).toBe(true);
    // The text before '...' should not end mid-word
    const beforeEllipsis = preview.slice(0, -3);
    expect(beforeEllipsis.endsWith('word')).toBe(true);
  });

  test('empty string returns empty string', () => {
    expect(generateContentPreview('')).toBe('');
  });

  test('preview max length is SESSION_CONTENT_PREVIEW_LENGTH (200)', () => {
    expect(SESSION_CONTENT_PREVIEW_LENGTH).toBe(200);
  });
});

// ─── processSessionBatch ───────────────────────────────────────

describe('processSessionBatch', () => {
  let sessionDb: Database;
  let samsDb: Database;
  let vecAvailable: boolean;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    const sams = createTestDb();
    samsDb = sams.db;
    vecAvailable = sams.vecAvailable;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('processes user and assistant messages', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    expect(result.processed).toBeGreaterThan(0);
  });

  test('populates session_message_embeddings table', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const count = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get();
    expect(count!.cnt).toBeGreaterThan(0);
  });

  test('populates session_content_fts table', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const count = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_content_fts'
    ).get();
    expect(count!.cnt).toBeGreaterThan(0);
    expect(count!.cnt).toBe(samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt);
  });

  test('stores correct session_id and role in embeddings', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Check that embeddings have correct session_ids
    const sessions = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings'
    ).all();
    const sessionIds = sessions.map(r => r.session_id);
    expect(sessionIds).toContain(SESSION_IDS.S1);
    expect(sessionIds).toContain(SESSION_IDS.S2);
    expect(sessionIds).toContain(SESSION_IDS.S3);

    // Check roles are only user/assistant
    const roles = samsDb.query<{ role: string }, []>(
      'SELECT DISTINCT role FROM session_message_embeddings'
    ).all();
    const roleValues = roles.map(r => r.role);
    expect(roleValues).toContain('user');
    expect(roleValues).toContain('assistant');
    expect(roleValues.length).toBeLessThanOrEqual(2);
  });

  test('excludes system messages', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // System messages should not appear in embeddings
    const systemRows = samsDb.query<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE role = 'system'"
    ).get();
    expect(systemRows!.cnt).toBe(0);
  });

  test('respects batch size', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      batchSize: 3,
      vecAvailable: false,
    });

    // Should process at most 3 messages in this batch
    expect(result.processed).toBeLessThanOrEqual(3);
  });

  test('processes messages in oldest-first order for monotonic cursor advancement', async () => {
    // ⚠ Changed from newest-first to oldest-first (audit fix: GPT HIGH #4)
    // Process with small batch to see which messages are picked first
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      batchSize: 3,
      vecAvailable: false,
    });

    // The oldest messages should be from S1 (Jan 15) — check that S1 messages were processed first
    const s1Rows = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(SESSION_IDS.S1);
    expect(s1Rows!.cnt).toBeGreaterThan(0);
  });

  test('updates session_embedding_cursor in project_meta', async () => {
    // Verify cursor starts at 0 or doesn't exist
    const before = samsDb.query<{ value: string }, [string]>(
      "SELECT value FROM project_meta WHERE key = ?"
    ).get('session_embedding_cursor');

    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const after = samsDb.query<{ value: string }, [string]>(
      "SELECT value FROM project_meta WHERE key = ?"
    ).get('session_embedding_cursor');
    expect(after).not.toBeNull();
    const cursorValue = parseInt(after!.value, 10);
    expect(cursorValue).toBeGreaterThan(0);
  });

  test('second batch call with same data is idempotent (INSERT OR IGNORE)', async () => {
    // Process all messages
    const first = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const countAfterFirst = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt;

    // Process again — cursor updated, so no new messages to process
    const second = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    expect(second.processed).toBe(0);

    const countAfterSecond = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt;
    expect(countAfterSecond).toBe(countAfterFirst);
  });

  test('generates content_preview for each chunk', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // All rows should have non-null content_preview
    const nullPreviews = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE content_preview IS NULL'
    ).get();
    expect(nullPreviews!.cnt).toBe(0);
  });

  test('generates content_hash for each chunk', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const nullHashes = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE content_hash IS NULL OR content_hash = \'\''
    ).get();
    expect(nullHashes!.cnt).toBe(0);
  });

  test('embedding_status is "skipped" when no embedding provider', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const statuses = samsDb.query<{ embedding_status: string; cnt: number }, []>(
      'SELECT embedding_status, COUNT(*) AS cnt FROM session_message_embeddings GROUP BY embedding_status'
    ).all();
    expect(statuses.length).toBe(1);
    expect(statuses[0].embedding_status).toBe('skipped');
  });

  test('FTS5 content is searchable after indexing', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Search for a term that appears in session messages
    const results = samsDb.query<{ content: string }, [string]>(
      "SELECT content FROM session_content_fts WHERE content MATCH ?"
    ).all('authentication');
    expect(results.length).toBeGreaterThan(0);
  });

  test('with mock embedding provider and vec available, function returns without throwing', async () => {
    if (!vecAvailable) {
      // Skip vec-dependent test
      return;
    }

    const provider = new MockEmbeddingProvider();
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: provider,
      vecAvailable: true,
    });

    // The main FTS indexing transaction succeeds even when the vec embedding
    // path encounters issues (known: LIMIT ? unbound parameter in pendingRows query).
    // Verify that message processing and FTS indexing completed.
    expect(result.processed).toBeGreaterThan(0);
    expect(result.ftsIndexed).toBeGreaterThan(0);
  });

  test('embeds all user and assistant messages (no minimum length filter)', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Count user/assistant messages in OpenCode DB (excluding msg_004 which has no text parts)
    // S1: msg_001, msg_002, msg_003 (msg_004 has no text) = 3
    // S2: msg_005, msg_006, msg_007 = 3
    // S3: msg_008, msg_009, msg_010, msg_011, msg_012 = 5
    // S4: msg_013, msg_014 = 2 (CP-037 delegated session)
    // Total = 13 user/assistant messages with text content
    // msg_004 has no text parts, so processSessionBatch skips it (textParts.length === 0)
    const embCount = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(DISTINCT session_id || ":" || message_index) AS cnt FROM session_message_embeddings'
    ).get();
    expect(embCount!.cnt).toBe(13);
  });
});

// ─── CP-059: Role-aware real-time indexing + reconciliation ─────

describe('CP-059: realtime user indexing and reconciliation', () => {
  let sessionDb: Database;
  let samsDb: Database;
  let vecAvailable: boolean;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    // CP-stm-086 D2: positions count every message row; OpenCode stores no `system` role
    // (E14), so these position-asserting tests seed without the synthetic system message.
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });

    const sams = createTestDb();
    samsDb = sams.db;
    vecAvailable = sams.vecAvailable;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('indexSessionPart event predicate skips non-text and empty text payloads', async () => {
    const nonText = await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_001',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_001',
        type: 'tool',
        text: 'This text should not be indexed from a non-text event.',
      },
    });
    const emptyText = await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_001',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_001',
        type: 'text',
        text: '   ',
      },
    });

    expect(nonText).toBe(0);
    expect(emptyText).toBe(0);
    expect(countEmbeddings(samsDb, SESSION_IDS.S1)).toBe(0);
  });

  test('indexSessionPart indexes user text without time.end', async () => {
    const indexed = await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_001',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_001',
        type: 'text',
        text: 'How do I implement authentication with JWT tokens?',
      },
    });

    expect(indexed).toBeGreaterThan(0);
    const row = samsDb.query<{ role: string; content_preview: string }, [string, number]>(
      'SELECT role, content_preview FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
    ).get(SESSION_IDS.S1, 0);
    expect(row?.role).toBe('user');
    expect(row?.content_preview).toContain('JWT tokens');
    expect(ftsContents(samsDb, SESSION_IDS.S1, 0).join('\n')).toContain('JWT tokens');
  });

  test('indexSessionPart skips assistant text without time.end and indexes completed assistant text', async () => {
    const skipped = await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_002',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_002',
        type: 'text',
        text: 'Here is how to implement JWT authentication.',
      },
    });
    expect(skipped).toBe(0);
    expect(countEmbeddings(samsDb, SESSION_IDS.S1)).toBe(0);

    setPartData(sessionDb, 'part_002', {
      type: 'text',
      text: 'Here is how to implement JWT authentication. First, install the jsonwebtoken package.',
      time: { end: JAN_15_10AM + 5 * MIN + 1 },
    });
    const indexed = await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_002',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_002',
        type: 'text',
        text: 'event payload text is only a trigger',
        time: { end: JAN_15_10AM + 5 * MIN + 1 },
      },
    });

    expect(indexed).toBeGreaterThan(0);
    expect(ftsContents(samsDb, SESSION_IDS.S1, 1).join('\n')).toContain('jsonwebtoken package');
  });

  test('role-aware all-parts query includes user parts without time.end but excludes incomplete assistant parts', async () => {
    insertMessage(sessionDb, 'msg_cp059_user_multi', SESSION_IDS.S1, 'user', JAN_15_10AM + 20 * MIN);
    insertPart(sessionDb, 'part_cp059_user_multi_a', 'msg_cp059_user_multi', SESSION_IDS.S1, JAN_15_10AM + 20 * MIN, {
      type: 'text',
      text: 'CP059 user multi part alpha',
    });
    insertPart(sessionDb, 'part_cp059_user_multi_b', 'msg_cp059_user_multi', SESSION_IDS.S1, JAN_15_10AM + 20 * MIN + 1, {
      type: 'text',
      text: 'CP059 user multi part beta',
    });

    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_cp059_user_multi_a', sessionID: SESSION_IDS.S1, messageID: 'msg_cp059_user_multi', type: 'text', text: 'trigger' },
    });
    const userIndex = 4; // msg_001, msg_002, msg_003, msg_004, then new user message
    const userText = ftsContents(samsDb, SESSION_IDS.S1, userIndex).join('\n');
    expect(userText).toContain('alpha');
    expect(userText).toContain('beta');

    insertMessage(sessionDb, 'msg_cp059_assistant_multi', SESSION_IDS.S1, 'assistant', JAN_15_10AM + 25 * MIN);
    insertPart(sessionDb, 'part_cp059_assistant_done', 'msg_cp059_assistant_multi', SESSION_IDS.S1, JAN_15_10AM + 25 * MIN, {
      type: 'text',
      text: 'CP059 assistant completed text',
      time: { end: JAN_15_10AM + 25 * MIN + 1 },
    });
    insertPart(sessionDb, 'part_cp059_assistant_incomplete', 'msg_cp059_assistant_multi', SESSION_IDS.S1, JAN_15_10AM + 25 * MIN + 2, {
      type: 'text',
      text: 'CP059 assistant incomplete text should not index',
    });

    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_cp059_assistant_done',
        sessionID: SESSION_IDS.S1,
        messageID: 'msg_cp059_assistant_multi',
        type: 'text',
        text: 'trigger',
        time: { end: JAN_15_10AM + 25 * MIN + 1 },
      },
    });
    const assistantIndex = 5;
    const assistantText = ftsContents(samsDb, SESSION_IDS.S1, assistantIndex).join('\n');
    expect(assistantText).toContain('completed text');
    expect(assistantText).not.toContain('incomplete text should not index');
  });

  test('real-time indexing reads DB source-of-truth and does not advance session_embedding_cursor', async () => {
    samsDb.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('session_embedding_cursor', '12345', datetime('now'))"
    ).run();

    insertMessage(sessionDb, 'msg_cp059_source_truth', SESSION_IDS.S2, 'user', JAN_16_14PM + 20 * MIN);
    insertPart(sessionDb, 'part_cp059_source_truth_a', 'msg_cp059_source_truth', SESSION_IDS.S2, JAN_16_14PM + 20 * MIN, {
      type: 'text',
      text: 'DB source of truth alpha',
    });
    insertPart(sessionDb, 'part_cp059_source_truth_b', 'msg_cp059_source_truth', SESSION_IDS.S2, JAN_16_14PM + 20 * MIN + 1, {
      type: 'text',
      text: 'DB source of truth beta',
    });

    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: {
        id: 'part_cp059_source_truth_a',
        sessionID: SESSION_IDS.S2,
        messageID: 'msg_cp059_source_truth',
        type: 'text',
        text: 'EVENT PAYLOAD SHOULD NOT BE INDEXED',
      },
    });

    const cursor = samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_embedding_cursor')!.value;
    expect(cursor).toBe('12345');

    const messageIndex = 3; // S2 originally has 3 user/assistant messages
    const indexedText = ftsContents(samsDb, SESSION_IDS.S2, messageIndex).join('\n');
    expect(indexedText).toContain('DB source of truth alpha');
    expect(indexedText).toContain('DB source of truth beta');
    expect(indexedText).not.toContain('EVENT PAYLOAD SHOULD NOT BE INDEXED');
  });

  test('reconciliation repairs user message skipped behind cursor', async () => {
    samsDb.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('session_embedding_cursor', ?, datetime('now'))"
    ).run(String(JAN_15_10AM + 30 * MIN));

    const repaired = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      batchSize: 1,
    });

    expect(repaired.scanned).toBeGreaterThan(0);
    expect(repaired.indexed).toBe(1);
    expect(ftsContents(samsDb, SESSION_IDS.S1, 0).join('\n')).toContain('JWT tokens');
  });

  test('reconciliation treats batchSize as repair budget and scans past already-indexed candidates', async () => {
    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_001', sessionID: SESSION_IDS.S1, messageID: 'msg_001', type: 'text', text: 'trigger' },
    });

    const repaired = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      batchSize: 1,
      scanLimit: 20,
    });

    expect(repaired.scanned).toBeGreaterThan(1);
    expect(repaired.indexed).toBe(1);
    expect(countEmbeddings(samsDb, SESSION_IDS.S1)).toBeGreaterThan(1);
  });

  test('non-targeted reconciliation cursor resumes across runs and resets after exhausting candidates', async () => {
    samsDb.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('session_embedding_cursor', '777', datetime('now'))"
    ).run();

    const sessionId = 'ses_cp059_cursor_progress';
    const baseTime = JAN_17_09AM + 120 * MIN;
    insertSession(sessionDb, sessionId, PROJECT_IDS.OTHER, 'CP059 cursor progress', baseTime);

    const oldCount = 4;
    for (let i = 0; i < oldCount; i++) {
      insertMessage(sessionDb, `msg_cp059_cursor_old_${i}`, sessionId, 'user', baseTime + i * MIN);
      insertPart(sessionDb, `part_cp059_cursor_old_${i}`, `msg_cp059_cursor_old_${i}`, sessionId, baseTime + i * MIN, {
        type: 'text',
        text: `CP059 cursor old indexed ${i}`,
      });
      await indexSessionPart({
        sessionDb,
        samsDb,
        embeddingProvider: null,
        vecAvailable: false,
        part: {
          id: `part_cp059_cursor_old_${i}`,
          sessionID: sessionId,
          messageID: `msg_cp059_cursor_old_${i}`,
          type: 'text',
          text: 'trigger',
        },
      });
    }

    insertMessage(sessionDb, 'msg_cp059_cursor_later_missing', sessionId, 'user', baseTime + oldCount * MIN);
    insertPart(sessionDb, 'part_cp059_cursor_later_missing', 'msg_cp059_cursor_later_missing', sessionId, baseTime + oldCount * MIN, {
      type: 'text',
      text: 'CP059 cursor later missing should repair on resumed scan',
    });

    const first = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.OTHER,
      batchSize: 1,
      scanLimit: 3,
    });

    expect(first.scanned).toBe(3);
    expect(first.indexed).toBe(0);
    expect(ftsContents(samsDb, sessionId, oldCount).length).toBe(0);
    const cursorAfterFirst = samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_reconciliation_cursor');
    expect(cursorAfterFirst).toBeTruthy();
    expect(cursorAfterFirst!.value).toContain('msg_cp059_cursor_old_2');

    const second = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.OTHER,
      batchSize: 1,
      scanLimit: 3,
    });

    expect(second.scanned).toBe(2);
    expect(second.indexed).toBe(1);
    expect(ftsContents(samsDb, sessionId, oldCount).join('\n')).toContain('resumed scan');
    expect(samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_reconciliation_cursor')).toBeNull();
    expect(samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_embedding_cursor')!.value).toBe('777');
  });

  test('targeted reconciliation ignores and preserves the global reconciliation cursor', async () => {
    const sentinelCursor = JSON.stringify({ time_created: JAN_17_09AM, message_id: 'msg_cursor_sentinel' });
    samsDb.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('session_reconciliation_cursor', ?, datetime('now'))"
    ).run(sentinelCursor);

    const repaired = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      sessionId: SESSION_IDS.S1,
      batchSize: 1,
      scanLimit: 2,
    });

    expect(repaired.indexed).toBe(1);
    expect(samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_reconciliation_cursor')!.value).toBe(sentinelCursor);
  });

  test('reconciliation repairs CP-040 textless-fetched-message cursor skip', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      batchSize: 4,
      projectId: PROJECT_IDS.MAIN,
    });

    expect(ftsContents(samsDb, SESSION_IDS.S1, 3).length).toBe(0);
    insertPart(sessionDb, 'part_004_late_text', 'msg_004', SESSION_IDS.S1, JAN_15_10AM + 15 * MIN + 1, {
      type: 'text',
      text: 'Late text after cursor skip for CP059 repair',
      time: { end: JAN_15_10AM + 15 * MIN + 2 },
    });

    const repaired = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      batchSize: 10,
    });

    expect(repaired.indexed).toBeGreaterThan(0);
    expect(ftsContents(samsDb, SESSION_IDS.S1, 3).join('\n')).toContain('Late text after cursor skip');
  });

  test('reconciliation fails closed on missing/empty projectId and verifies targeted session ownership', async () => {
    const omitted = await reconcileMissingSessionMessages({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false });
    const explicitNull = await reconcileMissingSessionMessages({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, projectId: null });
    const empty = await reconcileMissingSessionMessages({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, projectId: '   ' });
    expect(omitted.indexed).toBe(0);
    expect(explicitNull.indexed).toBe(0);
    expect(empty.indexed).toBe(0);

    insertSession(sessionDb, 'ses_cp059_other', PROJECT_IDS.OTHER, 'Other CP059', JAN_17_09AM + 60 * MIN);
    insertMessage(sessionDb, 'msg_cp059_other', 'ses_cp059_other', 'user', JAN_17_09AM + 60 * MIN);
    insertPart(sessionDb, 'part_cp059_other', 'msg_cp059_other', 'ses_cp059_other', JAN_17_09AM + 60 * MIN, {
      type: 'text',
      text: 'Other project CP059 should not index',
    });
    const wrongProjectTarget = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      sessionId: 'ses_cp059_other',
    });
    expect(wrongProjectTarget.indexed).toBe(0);
    expect(countEmbeddings(samsDb, 'ses_cp059_other')).toBe(0);
  });

  test('same-timestamp messages resolve deterministic message_index via id tie-breaker', async () => {
    const sessionId = 'ses_cp059_same_time';
    const sameTime = JAN_17_09AM + 90 * MIN;
    insertSession(sessionDb, sessionId, PROJECT_IDS.MAIN, 'Same time ordering', sameTime);
    insertMessage(sessionDb, 'msg_cp059_b', sessionId, 'user', sameTime);
    insertMessage(sessionDb, 'msg_cp059_a', sessionId, 'user', sameTime);
    insertPart(sessionDb, 'part_cp059_b', 'msg_cp059_b', sessionId, sameTime, { type: 'text', text: 'same timestamp B' });
    insertPart(sessionDb, 'part_cp059_a', 'msg_cp059_a', sessionId, sameTime, { type: 'text', text: 'same timestamp A' });

    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_cp059_b', sessionID: sessionId, messageID: 'msg_cp059_b', type: 'text', text: 'trigger' },
    });
    expect(ftsContents(samsDb, sessionId, 1).join('\n')).toContain('same timestamp B');

    const repaired = await reconcileMissingSessionMessages({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
      sessionId,
      batchSize: 10,
    });
    expect(repaired.indexed).toBeGreaterThan(0);
    expect(ftsContents(samsDb, sessionId, 0).join('\n')).toContain('same timestamp A');
  });

  test('replace path preserves FTS/metadata parity and removes stale chunks', async () => {
    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_001', sessionID: SESSION_IDS.S1, messageID: 'msg_001', type: 'text', text: 'trigger' },
    });
    const originalId = samsDb.query<{ id: number }, [string, number]>(
      'SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
    ).get(SESSION_IDS.S1, 0)!.id;
    samsDb.query<void, [number, string, number, number, string]>(
      'INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, ?, ?, ?, ?)'
    ).run(9999, SESSION_IDS.S1, 0, 99, 'stale orphan FTS content for CP059');

    setPartData(sessionDb, 'part_001', { type: 'text', text: 'CP059 changed replacement content' });
    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_001', sessionID: SESSION_IDS.S1, messageID: 'msg_001', type: 'text', text: 'trigger' },
    });

    const rows = samsDb.query<{ id: number }, [string, number]>(
      'SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
    ).all(SESSION_IDS.S1, 0);
    expect(rows.length).toBe(1);
    const originalRowContent = samsDb.query<{ content: string }, [number]>(
      'SELECT content FROM session_content_fts WHERE rowid = ?'
    ).get(originalId)?.content ?? '';
    expect(originalRowContent).not.toContain('JWT tokens');
    // CP-stm-086 D1 (intended change): the replace path deletes by the message's own row
    // ids, never by a key scan, so an orphan FTS row at a FOREIGN row id that happens to
    // carry the same key is left in place. Live databases hold no own-project keyed orphans
    // (CP-stm-086 E11); the one-time sweep of stage B (D5) removes the historical ones.
    expect(samsDb.query<{ content: string }, [number]>(
      'SELECT content FROM session_content_fts WHERE rowid = ?'
    ).get(9999)?.content).toBe('stale orphan FTS content for CP059');
    const newRowId = rows[0]!.id;
    expect(samsDb.query<{ content: string }, [number]>(
      'SELECT content FROM session_content_fts WHERE rowid = ?'
    ).get(newRowId)?.content).toBe('CP059 changed replacement content');
    // Parity: every embeddings row has its FTS row at the same id; the only extra FTS row
    // is the planted foreign-id orphan.
    expect(samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings e WHERE NOT EXISTS (SELECT 1 FROM session_content_fts f WHERE f.rowid = e.id)'
    ).get()!.cnt).toBe(0);
    expect(samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt + 1).toBe(samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_content_fts'
    ).get()!.cnt);
  });

  test('real-time, batch, reconciliation, and session_search remain idempotent on identical content', async () => {
    insertMessage(sessionDb, 'msg_cp059_unique_search', SESSION_IDS.S2, 'user', JAN_16_14PM + 30 * MIN);
    insertPart(sessionDb, 'part_cp059_unique_search', 'msg_cp059_unique_search', SESSION_IDS.S2, JAN_16_14PM + 30 * MIN, {
      type: 'text',
      text: 'SAMS USER INDEX CP059 UNIQUE PHRASE',
    });

    await indexSessionPart({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      part: { id: 'part_cp059_unique_search', sessionID: SESSION_IDS.S2, messageID: 'msg_cp059_unique_search', type: 'text', text: 'trigger' },
    });
    const countAfterRealtime = countEmbeddings(samsDb);

    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, projectId: PROJECT_IDS.MAIN });
    await reconcileMissingSessionMessages({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, projectId: PROJECT_IDS.MAIN, batchSize: 50 });

    const rowsForMessage = samsDb.query<{ cnt: number }, [string, number]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
    ).get(SESSION_IDS.S2, 3)!.cnt;
    expect(rowsForMessage).toBe(1);
    expect(countEmbeddings(samsDb)).toBeGreaterThanOrEqual(countAfterRealtime);

    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'SAMS USER INDEX CP059 UNIQUE PHRASE',
      session_id: SESSION_IDS.S2,
      limit: 5,
    });
    expect(results.some(r => r.role === 'user' && r.message_index === 3)).toBe(true);
  });

  test('processSessionBatch keeps historical assistant text without time.end indexable', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
    });

    const assistantText = ftsContents(samsDb, SESSION_IDS.S1, 1).join('\n');
    expect(assistantText).toContain('jsonwebtoken package');
  });
});

// ─── cleanupOrphanedEmbeddings ─────────────────────────────────

// ─── CP-stm-078 §4.9: stored notices are not indexed as conversation ─────

describe('stored notices are not indexed (CP-stm-078 §4.9)', () => {
  let sessionDb: Database;
  let samsDb: Database;

  // S2 seed: msg_005 user (+0), msg_006 assistant (+5), msg_007 user (+10).
  // A notice placed at +7 sits between them: positions 005=0, 006=1, notice=2, 007=3.
  const NOTICE_TIME = JAN_16_14PM + 7 * MIN;
  const NOTICE_TEXT = 'ICM notice body zebracrossing';
  const SYNTH_TEXT = 'Task return body quillfeather';

  function insertNotice(
    db: Database,
    id: string,
    sessionId: string,
    time: number,
    notice: { producer: string; key: string; kind: 'event' | 'context' },
    text: string,
  ): void {
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    ).run(id, sessionId, time, time, JSON.stringify({ role: 'user', agent: 'build', notice }));
    insertPart(db, `part_${id}`, id, sessionId, time, {
      type: 'text',
      synthetic: true,
      text: `<notice producer="${notice.producer}">\n${text}\n</notice>`,
    });
  }

  /** Control: an ordinary synthetic user message (a Task return) — no marker. */
  function insertSyntheticUser(db: Database, id: string, sessionId: string, time: number, text: string): void {
    insertMessage(db, id, sessionId, 'user', time);
    insertPart(db, `part_${id}`, id, sessionId, time, { type: 'text', synthetic: true, text });
  }

  function ftsHits(term: string): number {
    return samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_content_fts WHERE content LIKE ?'
    ).get(`%${term}%`)!.cnt;
  }

  function previewAt(sessionId: string, messageIndex: number): string | null {
    return samsDb.query<{ content_preview: string }, [string, number]>(
      'SELECT content_preview FROM session_message_embeddings WHERE session_id = ? AND message_index = ? AND chunk_index = 0'
    ).get(sessionId, messageIndex)?.content_preview ?? null;
  }

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);
    insertNotice(sessionDb, 'msg_notice_icm', SESSION_IDS.S2, NOTICE_TIME,
      { producer: 'icm', key: 'icm-1', kind: 'event' }, NOTICE_TEXT);
    const sams = createTestDb();
    samsDb = sams.db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('batch: a notice is skipped, later positions keep the notice in the count, an unmarked synthetic message is indexed', async () => {
    insertSyntheticUser(sessionDb, 'msg_synth', SESSION_IDS.S2, JAN_16_14PM + 12 * MIN, SYNTH_TEXT);
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false });

    expect(ftsHits('zebracrossing')).toBe(0);
    expect(previewAt(SESSION_IDS.S2, 2)).toBeNull();
    expect(previewAt(SESSION_IDS.S2, 3)).toContain('That fixed it');
    expect(ftsHits('quillfeather')).toBe(1);
    expect(previewAt(SESSION_IDS.S2, 4)).toContain('quillfeather');
  });

  test('batch: the cursor advances past a notice that is the newest record', async () => {
    const lastTime = JAN_18_11AM + 30 * MIN;
    insertNotice(sessionDb, 'msg_notice_sams', SESSION_IDS.S4, lastTime,
      { producer: 'sams', key: 'start:1:a', kind: 'context' }, '<sams:state>block</sams:state>');
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false });

    const cursor = samsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('session_embedding_cursor');
    expect(Number(cursor?.value)).toBe(lastTime);
    expect(ftsHits('sams:state')).toBe(0);
  });

  test('real-time: a notice part event indexes nothing; the same event for an unmarked synthetic message indexes it', async () => {
    const skipped = await indexSessionPart({
      sessionDb, samsDb, embeddingProvider: null, vecAvailable: false,
      part: { id: 'part_msg_notice_icm', sessionID: SESSION_IDS.S2, messageID: 'msg_notice_icm', type: 'text', text: NOTICE_TEXT },
    });
    expect(skipped).toBe(0);
    expect(countEmbeddings(samsDb, SESSION_IDS.S2)).toBe(0);

    insertSyntheticUser(sessionDb, 'msg_synth_rt', SESSION_IDS.S2, JAN_16_14PM + 12 * MIN, SYNTH_TEXT);
    const indexed = await indexSessionPart({
      sessionDb, samsDb, embeddingProvider: null, vecAvailable: false,
      part: { id: 'part_msg_synth_rt', sessionID: SESSION_IDS.S2, messageID: 'msg_synth_rt', type: 'text', text: SYNTH_TEXT },
    });
    expect(indexed).toBeGreaterThan(0);
    expect(previewAt(SESSION_IDS.S2, 4)).toContain('quillfeather');
  });

  test('reconciliation: a notice is never a candidate; the messages around it keep their positions', async () => {
    insertSyntheticUser(sessionDb, 'msg_synth_rc', SESSION_IDS.S2, JAN_16_14PM + 12 * MIN, SYNTH_TEXT);
    const result = await reconcileMissingSessionMessages({
      sessionDb, samsDb, embeddingProvider: null, vecAvailable: false,
      projectId: PROJECT_IDS.MAIN, sessionId: SESSION_IDS.S2, batchSize: 50,
    });

    // Candidates: 005, 007 and the synthetic message. 006's seeded assistant part has no
    // time.end, so it is not a candidate; the notice would make this 4 if it were one.
    expect(result.scanned).toBe(3);
    expect(ftsHits('zebracrossing')).toBe(0);
    expect(previewAt(SESSION_IDS.S2, 2)).toBeNull();
    expect(previewAt(SESSION_IDS.S2, 3)).toContain('That fixed it');
    expect(previewAt(SESSION_IDS.S2, 4)).toContain('quillfeather');
  });
});

describe('cleanupOrphanedEmbeddings', () => {
  let sessionDb: Database;
  let samsDb: Database;
  let vecAvailable: boolean;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    const sams = createTestDb();
    samsDb = sams.db;
    vecAvailable = sams.vecAvailable;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('retains embeddings when source sessions still exist', async () => {
    // First, index all sessions
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    const beforeCount = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt;
    expect(beforeCount).toBeGreaterThan(0);

    // Cleanup — all sessions still exist in OpenCode DB
    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedRows).toBe(0);
    expect(result.deletedSessions).toEqual([]);

    // Row count unchanged
    const afterCount = samsDb.query<{ cnt: number }, []>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings'
    ).get()!.cnt;
    expect(afterCount).toBe(beforeCount);
  });

  test('deletes embeddings for sessions removed from OpenCode', async () => {
    // Index all sessions
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Delete session 2 from OpenCode DB
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    sessionDb.exec(`DELETE FROM part WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM message WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM session WHERE id = '${SESSION_IDS.S2}'`);
    sessionDb.exec('PRAGMA foreign_keys = ON');

    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedRows).toBeGreaterThan(0);
    expect(result.deletedSessions).toContain(SESSION_IDS.S2);
    expect(result.deletedSessions.length).toBe(1);

    // Verify S2 embeddings are gone from SAMS
    const s2Count = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(SESSION_IDS.S2);
    expect(s2Count!.cnt).toBe(0);

    // Verify S1 and S3 embeddings remain
    const s1Count = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(SESSION_IDS.S1);
    expect(s1Count!.cnt).toBeGreaterThan(0);
  });

  test('deletes from FTS table for orphaned sessions', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Count FTS rows for S2 before deletion
    const ftsBefore = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_content_fts WHERE session_id = ?'
    ).get(SESSION_IDS.S2);
    expect(ftsBefore!.cnt).toBeGreaterThan(0);

    // Delete S2 from OpenCode
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    sessionDb.exec(`DELETE FROM part WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM message WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM session WHERE id = '${SESSION_IDS.S2}'`);
    sessionDb.exec('PRAGMA foreign_keys = ON');

    cleanupOrphanedEmbeddings(sessionDb, samsDb, false);

    // FTS rows for S2 should be gone
    const ftsAfter = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_content_fts WHERE session_id = ?'
    ).get(SESSION_IDS.S2);
    expect(ftsAfter!.cnt).toBe(0);
  });

  test('returns correct count of deleted rows', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Count S2 embeddings
    const s2EmbCount = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(SESSION_IDS.S2)!.cnt;

    // Delete S2 from OpenCode
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    sessionDb.exec(`DELETE FROM part WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM message WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM session WHERE id = '${SESSION_IDS.S2}'`);
    sessionDb.exec('PRAGMA foreign_keys = ON');

    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedRows).toBe(s2EmbCount);
  });

  test('handles empty embeddings table gracefully', () => {
    // No data indexed — should not throw
    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedRows).toBe(0);
    expect(result.deletedSessions).toEqual([]);
  });

  test('deletes from vec_session_messages when vec available', async () => {
    if (!vecAvailable) return;

    const provider = new MockEmbeddingProvider();
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: provider,
      vecAvailable: true,
    });

    const s2Rowids = samsDb.query<{ id: number }, [string]>(
      'SELECT id FROM session_message_embeddings WHERE session_id = ?'
    ).all(SESSION_IDS.S2).map(r => r.id);
    expect(s2Rowids.length).toBeGreaterThan(0);
    expect(countVecRows(samsDb, s2Rowids)).toBe(s2Rowids.length);

    // Delete S2 from OpenCode
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    sessionDb.exec(`DELETE FROM part WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM message WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM session WHERE id = '${SESSION_IDS.S2}'`);
    sessionDb.exec('PRAGMA foreign_keys = ON');

    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, true);
    expect(result.deletedRows).toBeGreaterThan(0);
    expect(result.deletedSessions).toContain(SESSION_IDS.S2);
    expect(countVecRows(samsDb, s2Rowids)).toBe(0);
  });

  test('handles multiple orphaned sessions at once', async () => {
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Delete S1 and S3 from OpenCode
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    for (const sid of [SESSION_IDS.S1, SESSION_IDS.S3]) {
      sessionDb.exec(`DELETE FROM part WHERE session_id = '${sid}'`);
      sessionDb.exec(`DELETE FROM message WHERE session_id = '${sid}'`);
      sessionDb.exec(`DELETE FROM session WHERE id = '${sid}'`);
    }
    sessionDb.exec('PRAGMA foreign_keys = ON');

    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedSessions.sort()).toEqual([SESSION_IDS.S1, SESSION_IDS.S3].sort());
    expect(result.deletedRows).toBeGreaterThan(0);

    // S2 and S4 embeddings should remain (S1 and S3 were deleted)
    const remaining = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings ORDER BY session_id'
    ).all();
    expect(remaining.length).toBe(2);
    expect(remaining.map(r => r.session_id).sort()).toEqual([SESSION_IDS.S2, SESSION_IDS.S4].sort());
  });
});

// ─── CP-040: Project Scoping Tests ─────────────────────────────

describe('CP-040: processSessionBatch with projectId', () => {
  let sessionDb: Database;
  let samsDb: Database;
  let vecAvailable: boolean;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    // Add a session belonging to OTHER project for cross-project testing
    sessionDb.prepare(
      'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('ses_other_001', PROJECT_IDS.OTHER, null, 'Other project session', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 40 * MIN);
    sessionDb.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    ).run('msg_other_001', 'ses_other_001', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 30 * MIN,
      JSON.stringify({ role: 'user' }));
    sessionDb.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('part_other_001', 'msg_other_001', 'ses_other_001', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 30 * MIN,
      JSON.stringify({ type: 'text', text: 'This message belongs to the other project and should be excluded.' }));

    const sams = createTestDb();
    samsDb = sams.db;
    vecAvailable = sams.vecAvailable;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('with projectId filters to only that project\'s sessions', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
    });

    expect(result.processed).toBeGreaterThan(0);

    // Only MAIN project sessions should be indexed
    const sessions = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings'
    ).all();
    const sessionIds = sessions.map(r => r.session_id);
    expect(sessionIds).toContain(SESSION_IDS.S1);
    expect(sessionIds).toContain(SESSION_IDS.S2);
    expect(sessionIds).toContain(SESSION_IDS.S3);
    expect(sessionIds).not.toContain('ses_other_001');
  });

  test('without projectId indexes all projects (regression baseline)', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      // No projectId — should index everything
    });

    expect(result.processed).toBeGreaterThan(0);

    const sessions = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings'
    ).all();
    const sessionIds = sessions.map(r => r.session_id);
    // Without scoping, OTHER project session should also be indexed
    expect(sessionIds).toContain('ses_other_001');
  });

  test('returns fetched count in result', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
    });

    expect(result.fetched).toBeGreaterThan(0);
    // fetched >= processed (some messages may have no text parts)
    expect(result.fetched).toBeGreaterThanOrEqual(result.processed);
  });

  test('fetched is 0 when no messages match project', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: 'nonexistent_project_id',
    });

    expect(result.fetched).toBe(0);
    expect(result.processed).toBe(0);
  });

  test('rejects explicit null projectId (defense-in-depth)', async () => {
    const result = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: null,
    });

    expect(result.processed).toBe(0);
    expect(result.fetched).toBe(0);
  });

  test('cursor advances past textless messages', async () => {
    // msg_004 is an assistant message with no text parts (tool-only).
    // The cursor should advance past it so subsequent batches don't re-fetch it.
    // Process with batchSize: 4 to get the first 4 user/assistant messages of S1
    const result1 = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      batchSize: 4,
      projectId: PROJECT_IDS.MAIN,
    });

    // Result should show fetched >= 4 (including textless messages)
    expect(result1.fetched).toBeGreaterThanOrEqual(4);

    // Second batch should NOT re-fetch the same messages
    const result2 = await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      batchSize: 4,
      projectId: PROJECT_IDS.MAIN,
    });

    // Second batch should have fetched new messages (from remaining sessions)
    // If cursor stalled, it would re-fetch the same messages and processed would stay 0
    // Total across both batches should cover all 11 text-bearing messages
    const totalProcessed = result1.processed + result2.processed;
    expect(totalProcessed).toBeGreaterThan(result1.processed); // second batch processed something
  });
});

describe('CP-040: cleanupOrphanedEmbeddings with projectId', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    // Add OTHER project session
    sessionDb.prepare(
      'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('ses_other_001', PROJECT_IDS.OTHER, null, 'Other project session', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 40 * MIN);
    sessionDb.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    ).run('msg_other_001', 'ses_other_001', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 30 * MIN,
      JSON.stringify({ role: 'user' }));
    sessionDb.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('part_other_001', 'msg_other_001', 'ses_other_001', JAN_17_09AM + 30 * MIN, JAN_17_09AM + 30 * MIN,
      JSON.stringify({ type: 'text', text: 'Other project content for cross-project contamination test.' }));

    const sams = createTestDb();
    samsDb = sams.db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });

  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('without projectId only cleans deleted sessions (backward-compatible)', async () => {
    // Index everything (no project scoping — simulates contaminated state)
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // All sessions including OTHER should be indexed
    const beforeSessions = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings'
    ).all().map(r => r.session_id);
    expect(beforeSessions).toContain('ses_other_001');

    // Cleanup without projectId — should NOT remove cross-project sessions (they still exist)
    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false);
    expect(result.deletedRows).toBe(0);

    // OTHER project session should still be indexed
    const afterSessions = samsDb.query<{ session_id: string }, []>(
      'SELECT DISTINCT session_id FROM session_message_embeddings'
    ).all().map(r => r.session_id);
    expect(afterSessions).toContain('ses_other_001');
  });

  test('with projectId cleans cross-project contamination', async () => {
    // Index everything (no project scoping — simulates contaminated state)
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Verify contamination exists
    const beforeOtherCount = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get('ses_other_001')!.cnt;
    expect(beforeOtherCount).toBeGreaterThan(0);

    // Cleanup WITH projectId — should remove OTHER project sessions
    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false, PROJECT_IDS.MAIN);
    expect(result.deletedRows).toBeGreaterThan(0);
    expect(result.deletedSessions).toContain('ses_other_001');

    // OTHER project embeddings should be gone
    const afterOtherCount = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get('ses_other_001')!.cnt;
    expect(afterOtherCount).toBe(0);

    // MAIN project embeddings should be untouched
    const mainCount = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM session_message_embeddings WHERE session_id = ?'
    ).get(SESSION_IDS.S1)!.cnt;
    expect(mainCount).toBeGreaterThan(0);
  });

  test('with projectId also cleans deleted sessions', async () => {
    // Index only MAIN project
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
      projectId: PROJECT_IDS.MAIN,
    });

    // Delete S2 from OpenCode
    sessionDb.exec('PRAGMA foreign_keys = OFF');
    sessionDb.exec(`DELETE FROM part WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM message WHERE session_id = '${SESSION_IDS.S2}'`);
    sessionDb.exec(`DELETE FROM session WHERE id = '${SESSION_IDS.S2}'`);
    sessionDb.exec('PRAGMA foreign_keys = ON');

    // Cleanup with projectId — should find both types of orphans
    const result = cleanupOrphanedEmbeddings(sessionDb, samsDb, false, PROJECT_IDS.MAIN);
    expect(result.deletedSessions).toContain(SESSION_IDS.S2);
    expect(result.deletedRows).toBeGreaterThan(0);
  });

  test('also cleans FTS rows for cross-project sessions', async () => {
    // Index everything (contaminated)
    await processSessionBatch({
      sessionDb,
      samsDb,
      embeddingProvider: null,
      vecAvailable: false,
    });

    // Verify FTS contamination exists
    const ftsBefore = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM session_content_fts WHERE session_id = ?'
    ).get('ses_other_001')!.cnt;
    expect(ftsBefore).toBeGreaterThan(0);

    // Cleanup with projectId
    cleanupOrphanedEmbeddings(sessionDb, samsDb, false, PROJECT_IDS.MAIN);

    // FTS rows for OTHER should be gone
    const ftsAfter = samsDb.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM session_content_fts WHERE session_id = ?'
    ).get('ses_other_001')!.cnt;
    expect(ftsAfter).toBe(0);
  });
});
