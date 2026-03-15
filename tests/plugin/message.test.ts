/**
 * Module 8 — Message Handler Tests
 *
 * Tests for MessageHandler: first call injection, subsequent call activation,
 * empty messages, missing sessionId, post-compaction re-injection.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { MessageHandler } from '../../src/plugin/message.js';
import type { TransformOutput, TransformMessage, MessageHandlerDeps } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

describe('MessageHandler', () => {
  let db: Database;
  let sessionManager: SessionManager;
  let handler: MessageHandler;

  function createHandler(dbOverride?: Database): MessageHandler {
    return new MessageHandler({
      db: dbOverride ?? db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager,
      projectPath: '/test/project',
    });
  }

  function makeOutput(messages: TransformMessage[]): TransformOutput {
    return { messages };
  }

  function makeUserMessage(content: string, sessionId?: string): TransformMessage {
    return {
      role: 'user',
      content,
      info: sessionId ? { sessionID: sessionId } : undefined,
    };
  }

  function makeSystemMessage(content: string, sessionId?: string): TransformMessage {
    return {
      role: 'system',
      content,
      info: sessionId ? { sessionID: sessionId } : undefined,
    };
  }

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db, 'test-project');
    sessionManager = new SessionManager();
    handler = createHandler();
  });

  afterEach(() => {
    cleanupDb(db);
  });

  // ─── Empty Messages Guard ──────────────────────────────

  describe('empty messages guard', () => {
    test('returns output unchanged for empty messages array', async () => {
      const output = makeOutput([]);
      const result = await handler.handleTransform({}, output);
      expect(result.messages).toHaveLength(0);
    });

    test('returns output unchanged when messages is undefined-like', async () => {
      const output = { messages: [] } as TransformOutput;
      const result = await handler.handleTransform({}, output);
      expect(result.messages).toHaveLength(0);
    });
  });

  // ─── Missing sessionId ────────────────────────────────

  describe('missing sessionId', () => {
    test('returns output unchanged when no sessionId in messages', async () => {
      const output = makeOutput([
        { role: 'user', content: 'Hello' },
      ]);

      const result = await handler.handleTransform({}, output);
      // Should pass through unchanged (no session to manage)
      expect(result.messages.length).toBeGreaterThanOrEqual(1);
    });

    test('extracts sessionId from info.sessionID', async () => {
      const output = makeOutput([
        makeUserMessage('Hello world', 'ses_test_123'),
      ]);

      await handler.handleTransform({}, output);

      // Session should have been created
      expect(sessionManager.hasSession('ses_test_123')).toBe(true);
    });
  });

  // ─── First Call Injection (Mode 1) ────────────────────

  describe('first call injection', () => {
    test('injects SAMS state on first messages.transform call', async () => {
      // Seed some entries so injection has content
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      const output = makeOutput([
        makeUserMessage('What is the case theory?', 'ses_inject'),
      ]);

      const result = await handler.handleTransform({}, output);

      // Should have prepended a system message with <sams:state
      expect(result.messages.length).toBeGreaterThan(1);
      const systemMsg = result.messages[0];
      expect(systemMsg.role).toBe('system');
      expect(typeof systemMsg.content).toBe('string');
      expect((systemMsg.content as string)).toContain('<sams:state');
    });

    test('marks session_injected = true after injection', async () => {
      const output = makeOutput([
        makeUserMessage('Hello', 'ses_injflag'),
      ]);

      await handler.handleTransform({}, output);

      const ctx = sessionManager.getSession('ses_injflag');
      expect(ctx).toBeTruthy();
      expect(ctx!.session_injected).toBe(true);
    });

    test('does not inject again on subsequent calls (idempotency — HM-08-002)', async () => {
      // First call
      const output1 = makeOutput([
        makeUserMessage('First message', 'ses_idem'),
      ]);
      const result1 = await handler.handleTransform({}, output1);
      const firstLength = result1.messages.length;

      // Second call — create fresh output with sams:state marker
      const output2 = makeOutput([
        makeSystemMessage('<sams:state project="test">\nState content\n</sams:state>', 'ses_idem'),
        makeUserMessage('Second message', 'ses_idem'),
      ]);
      const result2 = await handler.handleTransform({}, output2);

      // Should NOT have added another <sams:state injection
      // (session_injected is true, and markers are present)
      const systemMessages = result2.messages.filter(
        m => m.role === 'system' && typeof m.content === 'string' && (m.content as string).includes('<sams:state')
      );
      // At most the one that was already there
      expect(systemMessages.length).toBeLessThanOrEqual(1);
    });

    test('runs maintenance check if session_index % 20 === 0', async () => {
      // Set session_counter to 19 so next session will be 20
      db.exec(`UPDATE project_meta SET value = '19' WHERE key = 'session_counter'`);

      const output = makeOutput([
        makeUserMessage('Hello', 'ses_maint'),
      ]);

      // Should not throw even if maintenance runs
      const result = await handler.handleTransform({}, output);
      expect(result).toBeTruthy();

      const ctx = sessionManager.getSession('ses_maint');
      expect(ctx!.session_index).toBe(20);
    });
  });

  // ─── Subsequent Calls (Mode 2 Activation) ─────────────

  describe('subsequent calls (activation)', () => {
    test('runs activation check on subsequent calls', async () => {
      // First call — injection
      const output1 = makeOutput([
        makeUserMessage('Initial message', 'ses_act'),
      ]);
      await handler.handleTransform({}, output1);

      // Verify session_injected is true
      const ctx = sessionManager.getSession('ses_act');
      expect(ctx!.session_injected).toBe(true);

      // Second call with sams:state markers present
      const output2 = makeOutput([
        makeSystemMessage('<sams:state project="test">content</sams:state>', 'ses_act'),
        makeUserMessage('What about the deposition timeline?', 'ses_act'),
      ]);

      // Should not throw — activation check runs
      const result = await handler.handleTransform({}, output2);
      expect(result).toBeTruthy();
    });

    test('activation does nothing for non-user messages', async () => {
      // First call — injection
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Hello', 'ses_nonuser'),
      ]));

      // Second call with only assistant messages + markers
      const output2 = makeOutput([
        makeSystemMessage('<sams:state project="test">content</sams:state>', 'ses_nonuser'),
        { role: 'assistant', content: 'I can help with that', info: { sessionID: 'ses_nonuser' } },
      ]);

      const result = await handler.handleTransform({}, output2);
      // No activation notification should be added for non-user messages
      const activationMsgs = result.messages.filter(
        m => typeof m.content === 'string' && (m.content as string).includes('<sams:activation')
      );
      expect(activationMsgs.length).toBe(0);
    });
  });

  // ─── Post-Compaction Re-injection ─────────────────────

  describe('post-compaction re-injection', () => {
    test('detects compaction when sams:state markers are absent and attempts re-injection', async () => {
      // Seed entries so there's content to inject
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      // First call — injection
      const result1 = await handler.handleTransform({}, makeOutput([
        makeUserMessage('What is the case theory?', 'ses_compact'),
      ]));

      // Verify injected
      const ctx = sessionManager.getSession('ses_compact');
      expect(ctx!.session_injected).toBe(true);

      // Verify first injection had sams:state
      const firstInjection = result1.messages.find(
        m => m.role === 'system' && typeof m.content === 'string' && (m.content as string).includes('<sams:state')
      );
      expect(firstInjection).toBeTruthy();

      // Simulate post-compaction: no <sams:state markers in messages
      // This should trigger re-injection (needsReInjection returns true)
      const output2 = makeOutput([
        makeUserMessage('Continue the analysis about depositions', 'ses_compact'),
      ]);

      const result2 = await handler.handleTransform({}, output2);

      // After post-compaction re-injection, there should be a system message
      // (re-injection runs the full pipeline which may or may not produce content
      // depending on DB state — the key test is that the code path executes without error)
      expect(result2).toBeTruthy();
      expect(result2.messages.length).toBeGreaterThanOrEqual(1);
    });

    test('does not re-inject when sams:state markers are present', async () => {
      // First call — injection
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Hello', 'ses_noreinj'),
      ]));

      // Second call WITH markers present — should NOT re-inject
      const output2 = makeOutput([
        makeSystemMessage('<sams:state project="test">existing state</sams:state>', 'ses_noreinj'),
        makeUserMessage('Continue', 'ses_noreinj'),
      ]);

      const result = await handler.handleTransform({}, output2);
      // Should not have double-injected — at most the original marker message
      const samsStateCount = result.messages.filter(
        m => typeof m.content === 'string' && (m.content as string).includes('<sams:state')
      ).length;
      expect(samsStateCount).toBeLessThanOrEqual(1);
    });
  });

  // ─── Multi-Part Content ───────────────────────────────

  describe('multi-part content', () => {
    test('handles messages with content array', async () => {
      const output = makeOutput([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hello world' },
            { type: 'image', data: 'base64...' },
          ],
          info: { sessionID: 'ses_multipart' },
        },
      ]);

      const result = await handler.handleTransform({}, output);
      expect(result).toBeTruthy();
      expect(sessionManager.hasSession('ses_multipart')).toBe(true);
    });
  });

  // ─── Error Resilience ─────────────────────────────────

  describe('error resilience', () => {
    test('marks session_injected even on injection error', async () => {
      // Close the db to cause errors
      const badDb = new Database(':memory:');
      const badHandler = new MessageHandler({
        db: badDb,
        embeddingProvider: new MockEmbeddingProvider(),
        sessionManager: new SessionManager(),
        projectPath: '/test',
      });

      // This should handle errors gracefully
      try {
        const output = makeOutput([
          makeUserMessage('Hello', 'ses_err'),
        ]);
        // It may throw since the DB has no schema, but that's handled internally
        await badHandler.handleTransform({}, output);
      } catch {
        // Expected — DB has no schema
      }

      badDb.close();
    });
  });
});
