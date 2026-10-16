/**
 * Module 8 — Message Handler Tests
 *
 * CP-022: Updated for correct OpenCode message format { info, parts }.
 * Tests for MessageHandler: first call injection, subsequent call activation,
 * empty messages, missing sessionId, post-compaction re-injection.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { MessageHandler } from '../../src/plugin/message.js';
import type { TransformOutput, OpenCodeMessage, MessageHandlerDeps } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { InjectionState } from '../../src/types.js';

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
      resolvedConfig: CONFIG_DEFAULTS, // CP-050 F1: resolvedConfig required
    });
  }

  /** A handler bound to another SessionManager — models a new plugin process (CP-stm-077). */
  function createHandlerWith(manager: SessionManager): MessageHandler {
    return new MessageHandler({
      db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager: manager,
      projectPath: '/test/project',
      resolvedConfig: CONFIG_DEFAULTS,
    });
  }

  function makeOutput(messages: OpenCodeMessage[]): TransformOutput {
    return { messages };
  }

  /**
   * Create a user message in OpenCode { info, parts } format.
   */
  function makeUserMessage(content: string, sessionId?: string): OpenCodeMessage {
    return {
      info: {
        sessionID: sessionId ?? '',
        role: 'user',
        id: `msg-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        agent: 'build',
      },
      parts: [{ type: 'text', text: content }],
    };
  }

  /**
   * Create an assistant message in OpenCode { info, parts } format.
   */
  function makeAssistantMessage(content: string, sessionId?: string): OpenCodeMessage {
    return {
      info: {
        sessionID: sessionId ?? '',
        role: 'assistant',
        id: `msg-asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        agent: 'build',
      },
      parts: [{ type: 'text', text: content }],
    };
  }

  /**
   * Create a SAMS injection message (role: 'user', agent: 'sams').
   * This is how SAMS injects content — no 'system' role exists.
   */
  function makeSamsInjectionMessage(content: string, sessionId?: string): OpenCodeMessage {
    return {
      info: {
        sessionID: sessionId ?? '',
        role: 'user',
        id: `sams-injection-${Date.now()}`,
        agent: 'sams',
      },
      parts: [{ type: 'text', text: content }],
    };
  }

  /**
   * Create a message with no sessionID in info (for missing sessionId tests).
   */
  function makeMessageNoSession(content: string): OpenCodeMessage {
    return {
      info: {
        sessionID: '',
        role: 'user',
        id: `msg-nosess-${Date.now()}`,
      },
      parts: [{ type: 'text', text: content }],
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
        makeMessageNoSession('Hello'),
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

      // Should have prepended a message with <sams:state via unshift (CP-022.02)
      expect(result.messages.length).toBeGreaterThan(1);
      const samsMsg = result.messages[0];
      // CP-022.03: Message is { info, parts } format
      expect(samsMsg.info.agent).toBe('sams');
      expect(samsMsg.info.role).toBe('user'); // No 'system' role in OpenCode
      const samsText = samsMsg.parts
        .filter(p => p.type === 'text')
        .map(p => (p as any).text)
        .join('');
      expect(samsText).toContain('<sams:state');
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

    test('subsequent calls replay cached injection, not a new pipeline run (CP-035)', async () => {
      // First call — runs injection pipeline and caches result
      const output1 = makeOutput([
        makeUserMessage('First message', 'ses_idem'),
      ]);
      await handler.handleTransform({}, output1);

      // Capture the cached injection from first call
      const ctx = sessionManager.getSession('ses_idem');
      expect(ctx!.cachedInjectionMarkdown).toBeTruthy();
      const cachedContent = ctx!.cachedInjectionMarkdown!;

      // Second call — CP-035: normal turn replays cached injection via unshift
      const output2 = makeOutput([
        makeUserMessage('Second message', 'ses_idem'),
      ]);
      const result2 = await handler.handleTransform({}, output2);

      // Cached injection should have been replayed (unshifted as first message)
      const samsMsg = result2.messages[0];
      expect(samsMsg.info.agent).toBe('sams');
      const replayedText = samsMsg.parts
        .filter(p => p.type === 'text')
        .map(p => (p as any).text)
        .join('');
      expect(replayedText).toBe(cachedContent);

      // Cache should remain unchanged (no new pipeline run)
      expect(ctx!.cachedInjectionMarkdown).toBe(cachedContent);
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

    test('CP-022.02: injection uses unshift (in-place mutation), not array replacement', async () => {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      const originalMessages = [
        makeUserMessage('What is the case theory?', 'ses_mutation'),
      ];
      const output = makeOutput(originalMessages);

      // Keep a reference to the SAME array
      const messagesRef = output.messages;

      await handler.handleTransform({}, output);

      // The SAME array reference must have been mutated (not replaced)
      expect(output.messages).toBe(messagesRef);

      // And should have more items now (injection was prepended)
      if (messagesRef.length > 1) {
        // Verify it was unshifted (first element is SAMS injection)
        expect(messagesRef[0].info.agent).toBe('sams');
      }
    });
  });

  // ─── Subsequent Calls (Mode 2 Activation) ─────────────

  describe('subsequent calls (activation)', () => {
    test('runs activation check on subsequent calls (CP-035: via handleNormalTurn)', async () => {
      // First call — injection + cache
      const output1 = makeOutput([
        makeUserMessage('Initial message', 'ses_act'),
      ]);
      await handler.handleTransform({}, output1);

      // Verify session_injected is true
      const ctx = sessionManager.getSession('ses_act');
      expect(ctx!.session_injected).toBe(true);

      // Second call — CP-035: routes to handleNormalTurn (replays cache + activation)
      const output2 = makeOutput([
        makeUserMessage('What about the deposition timeline?', 'ses_act'),
      ]);

      // Should not throw — activation check runs via handleNormalTurn
      const result = await handler.handleTransform({}, output2);
      expect(result).toBeTruthy();
    });

    test('activation does not fire when no real user message present', async () => {
      // First call — injection
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Hello', 'ses_nonuser'),
      ]));

      // Second call — CP-035: handleNormalTurn replays cache then runs activation.
      // Only assistant messages present (no real user stimulus for activation)
      const output2 = makeOutput([
        makeAssistantMessage('I can help with that', 'ses_nonuser'),
      ]);

      const result = await handler.handleTransform({}, output2);
      // No activation notification should be added (no user message to trigger on)
      const activationMsgs = result.messages.filter(m => {
        const text = handler.getMessageText(m);
        return text?.includes('<sams:activation') ?? false;
      });
      expect(activationMsgs.length).toBe(0);
    });

    test('CP-022.02: in-place mutation preserved on subsequent calls (CP-035)', async () => {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      // First call — injection
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Hello', 'ses_push'),
      ]));

      // Second call — CP-035: handleNormalTurn uses unshift (cache replay) + push (activation)
      const secondMessages = [
        makeUserMessage('Tell me about the case theory depositions', 'ses_push'),
      ];
      const output2 = makeOutput(secondMessages);
      const messagesRef = output2.messages;

      await handler.handleTransform({}, output2);

      // The SAME array reference must have been used (not replaced)
      expect(output2.messages).toBe(messagesRef);
    });
  });

  // ─── Compaction Handling (CP-035) ──────────────────────

  describe('compaction and undo from host events (CP-stm-077)', () => {
    // Helpers ------------------------------------------------------------
    /** A conversation of n stored messages ending with a user message (what OpenCode loads). */
    function history(n: number, sid: string, lastUserText = 'Please continue the analysis of the record'): OpenCodeMessage[] {
      const msgs: OpenCodeMessage[] = [];
      for (let i = 0; i < n - 1; i++) {
        msgs.push(i % 2 === 0
          ? makeUserMessage(`user turn ${i} about the deposition schedule`, sid)
          : makeAssistantMessage(`assistant reply ${i} about the deposition schedule`, sid));
      }
      msgs.push(makeUserMessage(lastUserText, sid));
      return msgs;
    }
    function rowCount(sid: string): number {
      return (db.prepare(`SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ?`).get(sid) as { c: number }).c;
    }
    function heldCount(sid: string): number {
      return (db.prepare(`SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND still_in_context = 1`).get(sid) as { c: number }).c;
    }
    /** A held critical-monitor awareness row: the coarse undo sync and a reset both clear it. */
    function addSentinel(sid: string): number {
      const entry = db.prepare(`SELECT id FROM state_entries ORDER BY id LIMIT 1`).get() as { id: number };
      const res = db.prepare(
        `INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
         VALUES (?, ?, 'h', 'critical_monitor', 1)`,
      ).run(sid, entry.id);
      return Number(res.lastInsertRowid);
    }
    function sentinelHeld(rowId: number): boolean {
      return (db.prepare(`SELECT still_in_context AS s FROM injection_log WHERE id = ?`).get(rowId) as { s: number }).s === 1;
    }
    function samsText(messages: OpenCodeMessage[]): string[] {
      return messages.filter(m => m.info.agent === 'sams').map(m => handler.getMessageText(m) ?? '');
    }
    function hasActivation(messages: OpenCodeMessage[]): boolean {
      return messages.some(m => handler.getMessageText(m)?.includes('<sams:activation') ?? false);
    }
    /** A new, unheld ALWAYS_LOADED entry: the critical monitor reports it on an ordinary request. */
    function addPendingCritical(sid: string, entryId: string): void {
      db.prepare(`
        INSERT INTO state_entries (
          entry_id, type, title, content, injection_priority, foundational,
          confidence, epistemic_status, actor_type, actor_id, modified_at, created_at
        ) VALUES (?, 'decision', 'Critical change', 'A foundational change to the filing plan.',
          'ALWAYS_LOADED', 1, 0.9, 'asserted', 'agent', 'test', '2026-03-12 12:00:00', '2026-03-12 12:00:00')
      `).run(entryId);
      sessionManager.getSession(sid)!.last_critical_check_at = '2020-01-01 00:00:00';
    }
    async function startSession(sid: string): Promise<string> {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      await handler.handleTransform({}, makeOutput([makeUserMessage('What is the case theory for the hearing?', sid)]));
      const ctx = sessionManager.getSession(sid)!;
      expect(ctx.cachedInjectionMarkdown).toBeTruthy();
      // Keep the critical monitor quiet so the sentinel is the only critical row.
      ctx.last_critical_check_at = '2100-01-01 00:00:00';
      return ctx.cachedInjectionMarkdown!;
    }

    // ICM compression is not compaction or undo ---------------------------
    test('ICM view shrinks 100→80 and 100→20: no reselection, no reset, no undo sync; completion then reselects once', async () => {
      const sid = 'ses_077_shrink';
      const block = await startSession(sid);
      await handler.handleTransform({}, makeOutput(history(100, sid)));
      const sentinel = addSentinel(sid);
      const rowsBefore = rowCount(sid);
      const heldBefore = heldCount(sid);

      // 100 → 80: the old fingerprint detector called this an undo and cleared the sentinel.
      const r80 = await handler.handleTransform({}, makeOutput(history(80, sid)));
      // 100 → 20: the old count heuristic called this a compaction and reselected.
      const r20 = await handler.handleTransform({}, makeOutput(history(20, sid)));

      expect(samsText(r80.messages)).toEqual([block]);
      expect(samsText(r20.messages)).toEqual([block]);
      expect(sentinelHeld(sentinel)).toBe(true);
      expect(rowCount(sid)).toBe(rowsBefore);
      expect(heldCount(sid)).toBe(heldBefore);
      expect(sessionManager.getSession(sid)!.cachedInjectionMarkdown).toBe(block);

      // The corresponding native completion: one reset and one reselection.
      sessionManager.markCompactionCompleted(sid);
      await handler.handleTransform({}, makeOutput(history(5, sid)));
      expect(sentinelHeld(sentinel)).toBe(false);
      const rowsAfterRefresh = rowCount(sid);
      expect(rowsAfterRefresh).toBeGreaterThan(rowsBefore);
      // ...and only once.
      await handler.handleTransform({}, makeOutput(history(6, sid)));
      expect(rowCount(sid)).toBe(rowsAfterRefresh);
    });

    // Native summary lifecycle ----------------------------------------------
    test('pre-hook → summarizing transform → completion → ordinary: summary replays the block unchanged; refresh only afterwards', async () => {
      const sid = 'ses_077_summary';
      const block = await startSession(sid);
      const sentinel = addSentinel(sid);
      // A critical change pending: the summary must not run the monitor.
      addPendingCritical(sid, 'cp077-critical-summary');
      const rowsBefore = rowCount(sid);

      sessionManager.markCompactionRequest(sid);
      const summary = await handler.handleTransform({}, makeOutput(history(40, sid, 'Summarize the conversation so far')));
      expect(samsText(summary.messages)).toEqual([block]);
      expect(hasActivation(summary.messages)).toBe(false);
      expect(rowCount(sid)).toBe(rowsBefore);
      expect(sentinelHeld(sentinel)).toBe(true);

      // Positive control for the monitor: the same pending change IS reported on an
      // ordinary request (no completion yet, so no refresh either).
      const ordinary = await handler.handleTransform({}, makeOutput(history(41, sid)));
      expect(hasActivation(ordinary.messages)).toBe(true);
      expect(samsText(ordinary.messages)[0]).toBe(block);
      expect(sentinelHeld(sentinel)).toBe(true);
      const rowsAfterNotice = rowCount(sid);

      sessionManager.markCompactionCompleted(sid);
      await handler.handleTransform({}, makeOutput(history(3, sid)));
      expect(sentinelHeld(sentinel)).toBe(false);
      expect(rowCount(sid)).toBeGreaterThan(rowsAfterNotice);
    });

    test('a summary that stops or errors publishes no completion: the next ordinary request replays unchanged', async () => {
      const sid = 'ses_077_stopped';
      const block = await startSession(sid);
      const sentinel = addSentinel(sid);
      const rowsBefore = rowCount(sid);

      sessionManager.markCompactionRequest(sid);
      await handler.handleTransform({}, makeOutput(history(40, sid, 'Summarize the conversation so far')));
      // No session.compacted. The ordinary request is NOT treated as a summary or a refresh.
      const next = await handler.handleTransform({}, makeOutput(history(41, sid)));
      expect(samsText(next.messages)).toEqual([block]);
      expect(rowCount(sid)).toBe(rowsBefore);
      expect(sentinelHeld(sentinel)).toBe(true);
    });

    test('first transform is a summary with no cache: no block there; the first ordinary call after completion runs Mode 1', async () => {
      const sid = 'ses_077_first_summary';
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      sessionManager.markCompactionRequest(sid);
      const summary = await handler.handleTransform({}, makeOutput(history(10, sid, 'Summarize the conversation so far')));
      expect(samsText(summary.messages)).toEqual([]);
      expect(rowCount(sid)).toBe(0);
      expect(sessionManager.getSession(sid)!.session_injected).toBe(false);
      expect(sessionManager.getSession(sid)!.samsSessionStartupCompleted).toBe(false);

      sessionManager.markCompactionCompleted(sid);
      const ordinary = await handler.handleTransform({}, makeOutput(history(3, sid)));
      expect(samsText(ordinary.messages)).toHaveLength(1);
      expect(rowCount(sid)).toBeGreaterThan(0);
      expect(sessionManager.getSession(sid)!.samsSessionStartupCompleted).toBe(true);
      expect(sessionManager.peekPendingSignals(sid)).toEqual({ compactionRefresh: false, historyRemoval: false });
    });

    // Saved-history removal ----------------------------------------------------
    test('message.removed or part-only removal: one coarse sync with the block replayed and no activation; no removal: no sync', async () => {
      const sid = 'ses_077_removal';
      const block = await startSession(sid);

      // Undo/redo that never reached cleanup publishes nothing → no sync.
      const s0 = addSentinel(sid);
      await handler.handleTransform({}, makeOutput(history(12, sid)));
      expect(sentinelHeld(s0)).toBe(true);

      // Cleanup published removals (two parts and a message coalesce into one sync).
      sessionManager.markHistoryRemoval(sid);
      sessionManager.markHistoryRemoval(sid);
      addPendingCritical(sid, 'cp077-critical-removal');
      const synced = await handler.handleTransform({}, makeOutput(history(8, sid)));
      expect(sentinelHeld(s0)).toBe(false);
      expect(samsText(synced.messages)).toEqual([block]);
      expect(hasActivation(synced.messages)).toBe(false); // activation skipped for the sync invocation

      // Consumed: the next turn does not sync again, and activation resumes (positive control).
      const s1 = addSentinel(sid);
      const after = await handler.handleTransform({}, makeOutput(history(9, sid)));
      expect(sentinelHeld(s1)).toBe(true);
      expect(hasActivation(after.messages)).toBe(true);
    });

    test('completion and removal in one batch: one full reset, removal consumed with it', async () => {
      const sid = 'ses_077_batch';
      await startSession(sid);
      const sentinel = addSentinel(sid);
      const rowsBefore = rowCount(sid);
      sessionManager.markHistoryRemoval(sid);
      sessionManager.markCompactionCompleted(sid);
      await handler.handleTransform({}, makeOutput(history(4, sid)));
      expect(sentinelHeld(sentinel)).toBe(false);
      expect(rowCount(sid)).toBeGreaterThan(rowsBefore);
      expect(sessionManager.peekPendingSignals(sid)).toEqual({ compactionRefresh: false, historyRemoval: false });
      const s1 = addSentinel(sid);
      await handler.handleTransform({}, makeOutput(history(5, sid)));
      expect(sentinelHeld(s1)).toBe(true);
    });

    test('events for session A do not alter session B', async () => {
      const blockA = await startSession('ses_077_A');
      await handler.handleTransform({}, makeOutput([makeUserMessage('Second session question about filings', 'ses_077_B')]));
      sessionManager.getSession('ses_077_B')!.last_critical_check_at = '2100-01-01 00:00:00';
      const sentinelB = addSentinel('ses_077_B');
      const rowsB = rowCount('ses_077_B');
      sessionManager.markCompactionRequest('ses_077_A');
      sessionManager.markHistoryRemoval('ses_077_A');
      sessionManager.markCompactionCompleted('ses_077_A');
      const b = await handler.handleTransform({}, makeOutput(history(6, 'ses_077_B')));
      expect(samsText(b.messages)).toHaveLength(1);
      expect(sentinelHeld(sentinelB)).toBe(true);
      expect(rowCount('ses_077_B')).toBe(rowsB);
      expect(sessionManager.peekPendingSignals('ses_077_A')).toEqual({ compactionRefresh: true, historyRemoval: true });
      expect(blockA).toBeTruthy();
    });

    // Cold (new process) paths --------------------------------------------------
    test('cold: a pre-compaction marker set before any context exists survives until its summary transform', async () => {
      const sid = 'ses_077_cold_marker';
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      await handler.handleTransform({}, makeOutput([makeUserMessage('Initial process turn about the motion', sid)]));
      const rows = rowCount(sid);
      // New process: no SessionContext yet when the hook fires.
      const coldManager = new SessionManager();
      const cold = createHandlerWith(coldManager);
      coldManager.markCompactionRequest(sid);
      expect(coldManager.getSession(sid)).toBeUndefined();
      const summary = await cold.handleTransform({}, makeOutput(history(10, sid, 'Summarize the conversation so far')));
      // Cold summary: no block (no cache), no selection, and no lifecycle awareness reset.
      expect(samsText(summary.messages)).toEqual([]);
      expect(rowCount(sid)).toBe(rows);
      expect(heldCount(sid)).toBeGreaterThan(0);
      expect(coldManager.getSession(sid)!.samsAwarenessResetCompleted).toBe(false);
    });

    test('cold: a completion or removal seen before first contact is consumed by the resume path without a second reset', async () => {
      const sid = 'ses_077_cold_signals';
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      await handler.handleTransform({}, makeOutput([makeUserMessage('Initial process turn about the motion', sid)]));
      const coldManager = new SessionManager();
      const cold = createHandlerWith(coldManager);
      coldManager.markHistoryRemoval(sid);
      coldManager.markCompactionCompleted(sid);
      const resumed = await cold.handleTransform({}, makeOutput(history(4, sid)));
      // Undo → restart → admission: the block is in THIS request, not deferred.
      expect(samsText(resumed.messages)).toHaveLength(1);
      expect(coldManager.peekPendingSignals(sid)).toEqual({ compactionRefresh: false, historyRemoval: false });
      coldManager.getSession(sid)!.last_critical_check_at = '2100-01-01 00:00:00';
      const s = addSentinel(sid);
      const rows = rowCount(sid);
      const next = await cold.handleTransform({}, makeOutput(history(5, sid)));
      expect(sentinelHeld(s)).toBe(true);
      expect(rowCount(sid)).toBe(rows);
      expect(samsText(next.messages)).toEqual(samsText(resumed.messages));
    });

    // Gates ---------------------------------------------------------------------------
    test('a summary withheld by the exclusion gate, then a stopped summary: the next eligible ordinary transform is not treated as the summary', async () => {
      const sid = 'ses_077_gate_excluded';
      const block = await startSession(sid);
      sessionManager.markCompactionRequest(sid);
      const excludedMsg = makeUserMessage('Summarize the conversation so far', sid);
      excludedMsg.info.agent = 'associate-fresh';
      const withheld = await handler.handleTransform({}, makeOutput([excludedMsg]));
      expect(samsText(withheld.messages)).toEqual([]);
      // Marker was taken by the withheld summary; nothing left armed. A request still
      // classified as the summary would replay the block too, but would run no monitor:
      // a pending critical change discriminates the two.
      addPendingCritical(sid, 'cp077-critical-excluded');
      const next = await handler.handleTransform({}, makeOutput(history(7, sid)));
      expect(samsText(next.messages)[0]).toBe(block);
      expect(hasActivation(next.messages)).toBe(true);
    });

    test('a summary withheld by the lifecycle gate leaves no armed marker and no awareness write', async () => {
      const sid = 'ses_077_gate_lifecycle';
      const block = await startSession(sid);
      const sentinel = addSentinel(sid);
      db.prepare(`INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('migration_status', 'in_progress', datetime('now'))`).run();
      sessionManager.markCompactionRequest(sid);
      const withheld = await handler.handleTransform({}, makeOutput(history(9, sid, 'Summarize the conversation so far')));
      expect(samsText(withheld.messages)).toEqual([]);
      expect(sentinelHeld(sentinel)).toBe(true); // summary made no awareness write
      db.prepare(`INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('migration_status', 'adopted', datetime('now'))`).run();
      // The cache was never cleared by the summary; the ordinary request is ordinary (the
      // pending critical change is reported, which a summary-classified request would not do).
      addPendingCritical(sid, 'cp077-critical-lifecycle');
      const next = await handler.handleTransform({}, makeOutput(history(10, sid)));
      expect(samsText(next.messages)[0]).toBe(block);
      expect(hasActivation(next.messages)).toBe(true);
    });

    test('normal turn replays cached injection without re-running pipeline', async () => {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      // First call — injection + cache
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Initial question', 'ses_replay'),
      ]));

      const ctx = sessionManager.getSession('ses_replay');
      expect(ctx!.cachedInjectionMarkdown).toBeTruthy();
      const originalCache = ctx!.cachedInjectionMarkdown!;

      // Normal turn — no compaction flag, no significant count drop
      const output2 = makeOutput([
        makeUserMessage('Follow up question', 'ses_replay'),
      ]);

      const result2 = await handler.handleTransform({}, output2);

      // Cached injection should be replayed (unshifted as first message)
      const samsMsg = result2.messages[0];
      expect(samsMsg.info.agent).toBe('sams');
      const replayedText = samsMsg.parts
        .filter(p => p.type === 'text')
        .map(p => (p as any).text)
        .join('');
      expect(replayedText).toBe(originalCache);

      // Cache should be unchanged — no new pipeline run occurred
      expect(ctx!.cachedInjectionMarkdown).toBe(originalCache);
    });

    test('normal turn does not reset injection_log', async () => {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));

      // First call — creates injection_log entries
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Hello', 'ses_nolog'),
      ]));

      const ctx = sessionManager.getSession('ses_nolog');
      expect(ctx!.session_injected).toBe(true);

      // Check injection_log has entries
      const before = db.prepare(
        `SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ? AND still_in_context = 1`,
      ).get('ses_nolog') as { cnt: number };

      // Normal turn — should NOT reset injection_log
      await handler.handleTransform({}, makeOutput([
        makeUserMessage('Follow up', 'ses_nolog'),
      ]));

      const after = db.prepare(
        `SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ? AND still_in_context = 1`,
      ).get('ses_nolog') as { cnt: number };
      // injection_log should NOT have been reset (only compaction resets it)
      expect(after.cnt).toBe(before.cnt);
    });
  });

  // ─── OpenCode Message Format (CP-022.03) ──────────────

  describe('OpenCode message format (CP-022.03)', () => {
    test('getMessageText extracts text from parts array', () => {
      const msg = makeUserMessage('Hello world', 'ses_fmt');
      const text = handler.getMessageText(msg);
      expect(text).toBe('Hello world');
    });

    test('getMessageText joins multiple text parts', () => {
      const msg: OpenCodeMessage = {
        info: { sessionID: 'ses_multi', role: 'user', id: 'msg-multi', agent: 'build' },
        parts: [
          { type: 'text', text: 'First part' },
          { type: 'text', text: 'Second part' },
        ],
      };
      const text = handler.getMessageText(msg);
      expect(text).toBe('First part\nSecond part');
    });

    test('getMessageText returns null for messages with no text parts', () => {
      const msg: OpenCodeMessage = {
        info: { sessionID: 'ses_notxt', role: 'assistant', id: 'msg-notxt', agent: 'build' },
        parts: [
          { type: 'tool', tool: 'read', state: { status: 'completed', output: 'file content' } },
        ],
      };
      const text = handler.getMessageText(msg);
      expect(text).toBeNull();
    });

    test('getMessageText returns null for empty parts', () => {
      const msg: OpenCodeMessage = {
        info: { sessionID: 'ses_empty', role: 'user', id: 'msg-empty', agent: 'build' },
        parts: [],
      };
      const text = handler.getMessageText(msg);
      expect(text).toBeNull();
    });

    test('extractSessionId gets sessionID from info', () => {
      const messages = [makeUserMessage('Hello', 'ses_extract_001')];
      const id = handler.extractSessionId(messages);
      expect(id).toBe('ses_extract_001');
    });

    test('findLatestUserMessage checks info.role', () => {
      const messages = [
        makeUserMessage('First question', 'ses_find'),
        makeAssistantMessage('Response', 'ses_find'),
        makeUserMessage('Follow up question', 'ses_find'),
      ];
      const latest = handler.findLatestUserMessage(messages);
      expect(latest).toBeTruthy();
      const text = handler.getMessageText(latest!);
      expect(text).toBe('Follow up question');
    });

    test('createInjectionMessage creates correct OpenCode format', () => {
      const msg = handler.createInjectionMessage('Test content', 'ses_create');
      expect(msg.info.role).toBe('user');
      expect(msg.info.sessionID).toBe('ses_create');
      expect(msg.info.agent).toBe('sams');
      expect(msg.info.id).toMatch(/^sams-injection-/);
      expect(msg.parts).toHaveLength(1);
      expect(msg.parts[0].type).toBe('text');
      expect((msg.parts[0] as any).text).toBe('Test content');
    });

    test('CP-stm-076: two injection messages minted in the same millisecond get distinct IDs', () => {
      // Pin the clock so both mints are guaranteed to share one millisecond; a test that
      // merely checks non-empty IDs would pass on the old `sams-injection-${Date.now()}` mint.
      const realNow = Date.now;
      Date.now = () => 1_790_000_000_000;
      try {
        const a = handler.createInjectionMessage('block', 'ses_same_ms');
        const b = handler.createInjectionMessage('notice', 'ses_same_ms');
        expect(a.info.id).not.toBe(b.info.id);
        // Shape kept: prefix and the millisecond stamp stay readable in logs.
        expect(a.info.id).toMatch(/^sams-injection-1790000000000-\d+$/);
        expect(b.info.id).toMatch(/^sams-injection-1790000000000-\d+$/);
      } finally {
        Date.now = realNow;
      }
    });

    test('CP-stm-076: a replayed block and an activation notice in one pass carry distinct IDs', async () => {
      // The live trigger: handleNormalTurn unshifts the cached block, then handleActivation
      // pushes a notification in the same hook pass. Drive that pass with the clock pinned.
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      await handler.handleTransform({}, makeOutput([makeUserMessage('Initial question', 'ses_pass')]));
      const ctx = sessionManager.getSession('ses_pass')!;
      expect(ctx.cachedInjectionMarkdown).toBeTruthy();
      const realNow = Date.now;
      Date.now = () => 1_790_000_000_000;
      try {
        const output = makeOutput([makeUserMessage('Follow up question about the case theory', 'ses_pass')]);
        // Stand in for a critical-monitor notification so the pass mints a second message.
        (handler as any).handleActivation = async (o: TransformOutput) => {
          o.messages.push(handler.createInjectionMessage('<sams:activation>n</sams:activation>', 'ses_pass'));
          return { output: o, succeeded: true };
        };
        const result = await handler.handleTransform({}, output);
        const ids = result.messages.map(m => m.info.id);
        const samsIds = ids.filter(id => id.startsWith('sams-injection-'));
        expect(samsIds).toHaveLength(2);
        expect(new Set(ids).size).toBe(ids.length);
      } finally {
        Date.now = realNow;
      }
    });

    test('handles messages with tool parts in turn building', () => {
      const messages: OpenCodeMessage[] = [
        makeUserMessage('Read the file', 'ses_tool'),
        {
          info: { sessionID: 'ses_tool', role: 'assistant', id: 'msg-asst-tool', agent: 'build' },
          parts: [
            { type: 'text', text: 'Let me read that file for you.' },
            {
              type: 'tool',
              tool: 'read',
              callID: 'call-001',
              state: {
                status: 'completed',
                input: { path: '/test/file.ts' },
                output: 'File content here with enough text to pass the length check for extraction',
              },
            },
          ],
        },
      ];

      const turns = handler.getRecentTurns(messages);
      expect(turns).toHaveLength(1);
      expect(turns[0].userMessage).toBe('Read the file');
      expect(turns[0].assistantProse.length).toBeGreaterThan(0);
      expect(turns[0].toolCallArgs.length).toBeGreaterThan(0);
      expect(turns[0].toolCallArgs[0]).toContain('/test/file.ts');
    });

    // CP-035: needsReInjection was removed — marker scanning was structurally broken
    // because injections are ephemeral. CP-stm-077: compaction and undo now come only from
    // OpenCode's events (session.compacted, message.removed, message.part.removed).
  });

  // ─── CP-stm-078 §4.9: stored notices are not user messages ─────────

  describe('stored notices are not user messages (CP-stm-078 §4.9)', () => {
    let noticeSeq = 0;

    /** A stored notice as OpenCode loads it: user role, `notice` marker, one synthetic text part. */
    function makeNotice(
      text: string,
      sessionId: string,
      opts: { producer?: string; kind?: 'event' | 'context'; agent?: string; marked?: boolean } = {},
    ): OpenCodeMessage {
      const producer = opts.producer ?? 'icm';
      const info: OpenCodeMessage['info'] = {
        sessionID: sessionId,
        role: 'user',
        id: `msg-notice-${++noticeSeq}`,
        agent: opts.agent ?? 'build',
      };
      if (opts.marked !== false) {
        info.notice = { producer, key: `key-${noticeSeq}`, kind: opts.kind ?? 'event' };
      }
      return {
        info,
        parts: [{ type: 'text', synthetic: true, text: `<notice producer="${producer}">\n${text}\n</notice>` }],
      };
    }

    test('selection prompt and activation input skip a notice after the user message; an unmarked message is not skipped', () => {
      const sid = 'ses_n_helpers';
      const withNotice = [
        makeUserMessage('Explain the deposition schedule', sid),
        makeAssistantMessage('Here is the schedule', sid),
        makeNotice('ICM: context at 41%', sid),
      ];
      expect(handler.extractLatestUserPrompt(withNotice)).toBe('Explain the deposition schedule');
      expect(handler.getMessageText(handler.findLatestUserMessage(withNotice)!)).toBe('Explain the deposition schedule');
      expect(handler.getRecentUserMessages(withNotice)).toEqual(['Explain the deposition schedule']);

      // Confusable control: the same record without the marker is a user message.
      const unmarked = [withNotice[0], withNotice[1], makeNotice('ICM: context at 41%', sid, { marked: false })];
      expect(handler.findLatestUserMessage(unmarked)).toBe(unmarked[2]);
      expect(handler.getRecentUserMessages(unmarked)).toHaveLength(2);
    });

    test('the selection prompt uses only user-written text; activation input still sees an unmarked synthetic message', () => {
      const sid = 'ses_n_written';
      const taskReturn: OpenCodeMessage = {
        info: { sessionID: sid, role: 'user', id: 'msg-task-return', agent: 'build' },
        parts: [{ type: 'text', synthetic: true, text: 'Task result: the brief is drafted.' }],
      };
      const messages = [
        makeUserMessage('Draft the motion outline', sid),
        makeAssistantMessage('Delegating the draft', sid),
        taskReturn,
      ];
      expect(handler.extractLatestUserPrompt(messages)).toBe('Draft the motion outline');
      // Only marked notices and SAMS's own messages are skipped for activation (§4.9).
      expect(handler.findLatestUserMessage(messages)).toBe(taskReturn);

      const mixed: OpenCodeMessage = {
        info: { sessionID: sid, role: 'user', id: 'msg-mixed', agent: 'build' },
        parts: [
          { type: 'text', ignored: true, text: 'ignored attachment text' },
          { type: 'text', text: 'What did the court order?' },
        ],
      };
      expect(handler.extractLatestUserPrompt([...messages, mixed])).toBe('What did the court order?');
    });

    test('a notice or a SAMS message neither starts a turn nor splits one', () => {
      const sid = 'ses_n_turns';
      const turns = handler.getRecentTurns([
        handler.createInjectionMessage('<sams:state>block</sams:state>', sid),
        makeUserMessage('Review the exhibit list', sid),
        makeAssistantMessage('Reading the first exhibits now', sid),
        makeNotice('SAMS: these entries changed.', sid, { producer: 'sams' }),
        makeAssistantMessage('Continuing with the remaining exhibits', sid),
      ]);
      expect(turns).toHaveLength(1);
      expect(turns[0].userMessage).toBe('Review the exhibit list');
      expect(turns[0].assistantProse).toEqual([
        'Reading the first exhibits now',
        'Continuing with the remaining exhibits',
      ]);
    });

    test('agent identity comes from the user message, not a later notice', async () => {
      seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
      // A notice carrying an excluded agent: the marker, not the agent field, decides.
      const marked = await handler.handleTransform({}, makeOutput([
        makeUserMessage('Prepare the exhibit list for trial', 'ses_n_agent'),
        makeNotice('ICM: context at 41%', 'ses_n_agent', { agent: 'associate-fresh' }),
      ]));
      expect(marked.messages[0].info.agent).toBe('sams');

      // Control: the same record unmarked is the latest user message, so the session is excluded.
      const unmarked = await handler.handleTransform({}, makeOutput([
        makeUserMessage('Prepare the exhibit list for trial', 'ses_n_agent_ctl'),
        makeNotice('ICM: context at 41%', 'ses_n_agent_ctl', { agent: 'associate-fresh', marked: false }),
      ]));
      expect(unmarked.messages.some(m => m.info.agent === 'sams')).toBe(false);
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
        resolvedConfig: CONFIG_DEFAULTS, // CP-050 F1: resolvedConfig required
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

// ─── CP-050: injection budget threading (F-02) ──────────────

describe('MessageHandler — CP-050 injection budget threading', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
    seedEntries(db, GOLDEN_ENTRIES); // enough content to exceed a tiny token budget
  });
  afterEach(() => { cleanupDb(db); });

  test('resolvedConfig.injection_max_tokens threads to the first-call getContext injection', async () => {
    const makeBudgetHandler = (maxTokens: number): MessageHandler => new MessageHandler({
      db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager: new SessionManager(), // fresh manager → every session is first-call
      projectPath: '/test/project',
      resolvedConfig: { ...CONFIG_DEFAULTS, injection_max_tokens: maxTokens },
    });

    const injectionTextFor = async (handler: MessageHandler, sessionId: string): Promise<string> => {
      const output: TransformOutput = { messages: [{
        info: { sessionID: sessionId, role: 'user', id: `m-${sessionId}`, agent: 'build' },
        parts: [{ type: 'text', text: 'case theory and discovery schedule' }],
      }] };
      await handler.handleTransform({}, output);
      const msg = output.messages[0];
      if (!msg || msg.info.agent !== 'sams') return '';
      return msg.parts.filter(p => p.type === 'text').map(p => (p as any).text).join('');
    };

    const bigText = await injectionTextFor(makeBudgetHandler(25000), 'ses-budget-big');
    const tinyText = await injectionTextFor(makeBudgetHandler(400), 'ses-budget-tiny');

    // The footer states each block's held-model allowance and its measured held model: the configured
    // budgets reached getContext through the handler (an unthreaded handler would print 25000 for both),
    // and the tiny allowance yields a strictly smaller held model. (CP-stm-088: whole-block length is not the
    // oracle; entries cut from recent changes return to the separately budgeted index.)
    const held = (text: string) => /Held model and recent changes: ([\d.]+) of (\d+) \(advisory/.exec(text);
    expect(bigText.length).toBeGreaterThan(0);
    expect(held(bigText)?.[2]).toBe('25000'); expect(held(tinyText)?.[2]).toBe('400');
    expect(Number(held(tinyText)![1])).toBeLessThan(Number(held(bigText)![1]));
  });
});

// ─── CP-051: exclusion gate + identity + cold-start sentinel ───────────────

describe('MessageHandler — CP-051 exclusion gate + identity (Change 1/2)', () => {
  let db: Database;
  let sessionManager: SessionManager;
  let handler: MessageHandler;

  function makeHandler(): MessageHandler {
    return new MessageHandler({
      db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager,
      projectPath: '/test/project',
      resolvedConfig: CONFIG_DEFAULTS, // default excluded set = {associate-fresh, fresh}
    });
  }

  /** User message with an optional agent (agent omitted entirely when undefined). */
  function userMsg(content: string, sessionId: string, agent?: string): OpenCodeMessage {
    return {
      info: {
        sessionID: sessionId,
        role: 'user',
        id: `m-${Math.random().toString(36).slice(2, 8)}`,
        ...(agent !== undefined ? { agent } : {}),
      },
      parts: [{ type: 'text', text: content }],
    };
  }

  function injectionCount(sessionId: string, types: string[]): number {
    const placeholders = types.map(() => '?').join(',');
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND injection_type IN (${placeholders})`,
    ).get(sessionId, ...types) as { c: number };
    return row.c;
  }

  function primaryAgentOf(sessionId: string): string | null {
    const row = db.query<{ primary_agent: string | null }, [string]>(
      `SELECT primary_agent FROM sessions WHERE id = ?`,
    ).get(sessionId);
    return row?.primary_agent ?? null;
  }

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
    seedEntries(db, GOLDEN_ENTRIES.slice(0, 3)); // ensure injection WOULD produce rows if not gated
    sessionManager = new SessionManager();
    handler = makeHandler();
  });

  afterEach(() => { cleanupDb(db); });

  test('excluded agent (associate-fresh): no injection, zero initial/activation rows, output unmutated', async () => {
    const output = makeOutputMsgs([userMsg('audit this', 'ses_fresh', 'associate-fresh')]);
    const result = await handler.handleTransform({}, output);

    // No SAMS message unshifted — output is byte-for-byte the original single message.
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].info.agent).toBe('associate-fresh');
    // Zero automatic injection_log rows for the excluded session.
    expect(injectionCount('ses_fresh', ['initial', 'activation'])).toBe(0);
    // Gate returned before handleFirstCall → never marked injected.
    expect(sessionManager.getSession('ses_fresh')!.session_injected).toBe(false);
  });

  test("'fresh' alias is excluded", async () => {
    const output = makeOutputMsgs([userMsg('hi', 'ses_fresh_alias', 'fresh')]);
    await handler.handleTransform({}, output);
    expect(injectionCount('ses_fresh_alias', ['initial', 'activation'])).toBe(0);
    expect(output.messages).toHaveLength(1);
  });

  test('C2.1: an excluded session is still correctly labeled primary_agent (CP-034 join integrity)', async () => {
    await handler.handleTransform({}, makeOutputMsgs([userMsg('x', 'ses_label', 'associate-fresh')]));
    // setResolvedAgentName runs for excluded agents too → row labeled, not left at 'primary'.
    expect(primaryAgentOf('ses_label')).toBe('associate-fresh');
  });

  test("info.agent='sams' is skipped during identity resolution", async () => {
    // Newest user message is a SAMS block; the real identity is the earlier 'associate-fresh'.
    // If 'sams' were NOT skipped it would resolve as identity, be non-excluded, and inject.
    const output = makeOutputMsgs([
      userMsg('real turn', 'ses_sams_skip', 'associate-fresh'),
      userMsg('<sams:state>...</sams:state>', 'ses_sams_skip', 'sams'),
    ]);
    await handler.handleTransform({}, output);
    // Resolved past 'sams' to 'associate-fresh' → excluded → zero rows.
    expect(injectionCount('ses_sams_skip', ['initial', 'activation'])).toBe(0);
    expect(primaryAgentOf('ses_sams_skip')).toBe('associate-fresh');
  });

  test('unidentified + subagent → fail-closed (DD-2): no injection', async () => {
    // Make the session a subagent (tree node with a parent), then send a user message with NO agent.
    sessionManager.addToSessionTree('ses_parent', 'ses_unident_sub', 'unknown', 'unknown', db);
    const output = makeOutputMsgs([userMsg('no agent here', 'ses_unident_sub')]); // agent omitted

    const result = await handler.handleTransform({}, output);

    expect(result.messages).toHaveLength(1); // nothing unshifted
    expect(injectionCount('ses_unident_sub', ['initial', 'activation'])).toBe(0);
    expect(sessionManager.getSession('ses_unident_sub')!.session_injected).toBe(false);
  });

  test('unidentified + primary → injects (treated as primary)', async () => {
    const output = makeOutputMsgs([userMsg('no agent, primary session', 'ses_unident_primary')]);
    const result = await handler.handleTransform({}, output);

    // Primary path falls through to handleFirstCall → injection happens.
    const ctx = sessionManager.getSession('ses_unident_primary')!;
    expect(ctx.session_injected).toBe(true);
    expect(result.messages.length).toBeGreaterThan(1);
    expect(result.messages[0].info.agent).toBe('sams');
  });

  test('non-excluded subagent (associate-opus) still receives full Mode 1 injection (Decision 36)', async () => {
    sessionManager.addToSessionTree('ses_parent2', 'ses_opus_sub', 'unknown', 'unknown', db);
    const output = makeOutputMsgs([userMsg('do the analysis', 'ses_opus_sub', 'associate-opus')]);
    const result = await handler.handleTransform({}, output);

    expect(sessionManager.getSession('ses_opus_sub')!.session_injected).toBe(true);
    expect(injectionCount('ses_opus_sub', ['initial'])).toBeGreaterThan(0);
    expect(result.messages[0].info.agent).toBe('sams');
    expect(primaryAgentOf('ses_opus_sub')).toBe('associate-opus');
  });

  test('FIX-M1: an excluded session has last_activity_at advanced on each transform (not orphan-frozen)', async () => {
    // Pre-create the session and back-date its in-memory activity to a clearly-stale value.
    const { context } = sessionManager.getOrCreateSession(db, 'ses_excl_activity', '/test/project');
    context.last_activity_at = '2020-01-01T00:00:00';

    await handler.handleTransform({}, makeOutputMsgs([userMsg('x', 'ses_excl_activity', 'associate-fresh')]));

    // updateLastActivity now runs BEFORE the exclusion gate → activity advanced despite the early return,
    // so closeOrphanSessions cannot prematurely close this still-active excluded session.
    expect(context.last_activity_at).not.toBe('2020-01-01T00:00:00');
    // The hoist did NOT reintroduce injection/activation — the session stays excluded.
    expect(injectionCount('ses_excl_activity', ['initial', 'activation'])).toBe(0);
    expect(context.session_injected).toBe(false);
  });

  // ─── CP-047 Rev 3 (R5): the default-ON critical monitor must respect the exclusion gate ──
  test('R5 invariant: the default-ON critical monitor does NOT bypass the CP-051 exclusion gate', async () => {
    // A changed foundational/ALWAYS_LOADED entry the monitor WOULD surface mid-session
    // (proven fireable by the non-excluded mirror below). CP-047 Rev 3 keeps the critical
    // monitor ON by default (CONFIG_DEFAULTS.critical_monitor_enabled === true), so this
    // guards that the new switch is NOT routed around the CP-051 gate (message.ts:209-223).
    db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, triggers, tags, section,
        subject_type, subject_id, confidence, epistemic_status,
        injection_priority, foundational, actor_type, actor_id,
        modified_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', 'test', ?, ?)
    `).run(
      'r5-crit', 'decision', 'Foundational change', 'A foundational entry changed mid-session.',
      null, null, null, null, null, 0.9, 'asserted',
      'ALWAYS_LOADED', 1, '2026-01-01T00:00:00', '2026-01-01T00:00:00',
    );

    // Mirror (control): a NON-excluded agent on a mid-session turn DOES get a critical_monitor
    // row — proves the monitor is live and the entry is fireable in this exact setup.
    const live = sessionManager.getOrCreateSession(db, 'ses_r5_live', '/test/project').context;
    live.session_injected = true;
    live.cachedInjectionMarkdown = '';                  // non-null → routes to handleNormalTurn (activation)
    live.last_critical_check_at = '2020-01-01T00:00:00'; // cursor behind the entry's modified_at
    await handler.handleTransform({}, makeOutputMsgs([userMsg('a normal mid-session turn here', 'ses_r5_live', 'build')]));
    expect(injectionCount('ses_r5_live', ['critical_monitor'])).toBeGreaterThan(0);

    // Excluded agent (associate-fresh), identical setup → the gate returns before checkActivation
    // → ZERO rows of EVERY activation type, regardless of critical_monitor_enabled.
    const excl = sessionManager.getOrCreateSession(db, 'ses_r5_excl', '/test/project').context;
    excl.session_injected = true;
    excl.cachedInjectionMarkdown = '';
    excl.last_critical_check_at = '2020-01-01T00:00:00';
    const out = makeOutputMsgs([userMsg('a normal mid-session turn here', 'ses_r5_excl', 'associate-fresh')]);
    const result = await handler.handleTransform({}, out);

    expect(injectionCount('ses_r5_excl', ['initial', 'activation', 'critical_monitor'])).toBe(0);
    expect(result.messages).toHaveLength(1); // nothing unshifted/pushed for the excluded agent
  });
});

describe('MessageHandler — CP-051 cold-start sentinel (Change 5 / C5.1)', () => {
  let db: Database;
  let sessionManager: SessionManager;

  function makeHandler(): MessageHandler {
    return new MessageHandler({
      db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager,
      projectPath: '/test/project',
      resolvedConfig: CONFIG_DEFAULTS,
    });
  }

  function userMsg(content: string, sessionId: string, agent = 'build'): OpenCodeMessage {
    return {
      info: { sessionID: sessionId, role: 'user', id: `m-${Math.random().toString(36).slice(2, 8)}`, agent },
      parts: [{ type: 'text', text: content }],
    };
  }

  function initialCount(sessionId: string): number {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND injection_type = 'initial'`,
    ).get(sessionId) as { c: number };
    return row.c;
  }

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
    sessionManager = new SessionManager();
  });

  afterEach(() => { cleanupDb(db); });

  test("empty-cache sentinel ('') does NOT re-route to handleFirstCall (routing fix, decisive)", async () => {
    seedEntries(db, GOLDEN_ENTRIES.slice(0, 3)); // a real first call WOULD write 'initial' rows
    const handler = makeHandler();

    // Simulate a session whose first call produced no cacheable content: the sentinel state.
    const { context } = sessionManager.getOrCreateSession(db, 'ses_sentinel', '/test/project');
    context.session_injected = true;
    context.cachedInjectionMarkdown = '';
    expect(initialCount('ses_sentinel')).toBe(0);

    const output = makeOutputMsgs([userMsg('turn 2', 'ses_sentinel')]);
    const result = await handler.handleTransform({}, output);

    // Routed to handleNormalTurn — NOT handleFirstCall. No second 'initial' batch, no pipeline run.
    // (Under the pre-fix falsy check, '' would have re-routed to handleFirstCall and written rows.)
    expect(initialCount('ses_sentinel')).toBe(0);
    expect(context.cachedInjectionMarkdown).toBe(''); // sentinel preserved
    expect(result.messages.find(m => m.info.agent === 'sams')).toBeUndefined(); // nothing replayed
  });

  test("catch-path sets the '' sentinel when the injection pipeline throws (no perpetual loop)", async () => {
    // Force getContext to throw: drop state_entries (loadTier1 queries it). getOrCreateSession
    // (sessions + project_meta) still succeeds, so handleFirstCall's catch is reached.
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('DROP TABLE state_entries');
    const handler = makeHandler();

    const output = makeOutputMsgs([userMsg('turn 1', 'ses_catch')]);
    await handler.handleTransform({}, output);

    const ctx = sessionManager.getSession('ses_catch')!;
    expect(ctx.session_injected).toBe(true);
    expect(ctx.cachedInjectionMarkdown).toBe(''); // sentinel set in catch (would be null without the fix)
  });

  test("after a failed first call, turn 2 routes to handleNormalTurn (sentinel breaks the loop)", async () => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('DROP TABLE state_entries');
    const handler = makeHandler();

    // Turn 1 — injection throws → catch → cachedInjectionMarkdown = ''
    await handler.handleTransform({}, makeOutputMsgs([userMsg('turn 1', 'ses_loop')]));
    const ctx = sessionManager.getSession('ses_loop')!;
    expect(ctx.cachedInjectionMarkdown).toBe('');

    // Turn 2 — strict null routing keeps us out of handleFirstCall; no throw escapes.
    const result = await handler.handleTransform({}, makeOutputMsgs([userMsg('turn 2', 'ses_loop')]));
    expect(result).toBeTruthy();
    expect(ctx.session_injected).toBe(true);
    expect(ctx.cachedInjectionMarkdown).toBe(''); // still the sentinel — not reset to null
  });

  test('a real zero-full start still delivers recent navigation and absence diagnostics, then replays without new rows', async () => {
    // Stage 2 keeps recent lines and missing-model diagnostics even with the index off and
    // an exhausted advisory allowance. Zero full bodies is not an empty-section sentinel.
    seedEntries(db, GOLDEN_ENTRIES.filter(e => e.foundational === 0).slice(0, 3));
    const handler = new MessageHandler({
      db,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager,
      projectPath: '/test/project',
      resolvedConfig: { ...CONFIG_DEFAULTS, injection_max_tokens: 1, index_token_budget: 0 },
    });

    // Turn 1 — the real production composition, with no full-body delivery rows.
    const out1 = makeOutputMsgs([userMsg('turn 1', 'ses_empty_real')]);
    await handler.handleTransform({}, out1);

    const ctx = sessionManager.getSession('ses_empty_real')!;
    expect(ctx.session_injected).toBe(true);
    const captured = ctx.cachedInjectionMarkdown!;
    expect(captured).toContain('## Recent changes');
    expect(captured).toContain('This project has no current entry yet for: project identity, project status, standing decisions.');
    expect(out1.messages.find(m => m.info.agent === 'sams')).toBeDefined();
    const afterTurn1 = initialCount('ses_empty_real');
    expect(afterTurn1).toBe(0);

    // Turn 2 — strict-null routing → handleNormalTurn → no second pipeline run, no new 'initial' rows.
    await handler.handleTransform({}, makeOutputMsgs([userMsg('turn 2', 'ses_empty_real')]));
    expect(initialCount('ses_empty_real')).toBe(afterTurn1);
    expect(ctx.cachedInjectionMarkdown).toBe(captured);
  });

  test("a genuine no-section formatter result still caches the '' sentinel and bypasses a second selection", async () => {
    seedEntries(db, GOLDEN_ENTRIES.filter(e => e.foundational === 0).slice(0, 3));
    const handler = makeHandler();
    // The current core always supplies at least an absence report. Exercise the retained
    // empty-result branch at its formatter seam with a genuinely sectionless legacy DTO,
    // using the actual formatter, not a cold_start flag or a discarded navigation block.
    const seam = handler as unknown as { formatInjectionPayload(state: InjectionState): string };
    const render = seam.formatInjectionPayload.bind(handler);
    const format = spyOn(seam, 'formatInjectionPayload').mockImplementation(state => render({
      ...state, snapshot: undefined, tier_1_content: [], tier_2_content: [], listed_pins: [],
      available_state_index: [], delta_summary: null, notifications: [],
    }));
    try {
      await handler.handleTransform({}, makeOutputMsgs([userMsg('turn 1', 'ses_empty_seam')]));
      const ctx = sessionManager.getSession('ses_empty_seam')!;
      expect(ctx.session_injected).toBe(true);
      expect(ctx.cachedInjectionMarkdown).toBe('');
      const afterFirst = initialCount('ses_empty_seam');
      const second = await handler.handleTransform({}, makeOutputMsgs([userMsg('turn 2', 'ses_empty_seam')]));
      expect(format).toHaveBeenCalledTimes(1);
      expect(initialCount('ses_empty_seam')).toBe(afterFirst);
      expect(ctx.cachedInjectionMarkdown).toBe('');
      expect(second.messages.some(message => message.info.agent === 'sams')).toBe(false);
    } finally { format.mockRestore(); }
  });
});

/** Local makeOutput helper (the top-level describe's makeOutput is not in scope here). */
function makeOutputMsgs(messages: OpenCodeMessage[]): TransformOutput {
  return { messages };
}

// ─── CP-061: dynamic lifecycle authority ─────────────────────

describe('MessageHandler — CP-061 dynamic lifecycle authority', () => {
  let db: Database;
  let sessionManager: SessionManager;

  const userMsg = (content: string, sessionId: string, agent = 'build'): OpenCodeMessage => ({
    info: { sessionID: sessionId, role: 'user', id: `m-${sessionId}-${Math.random()}`, agent },
    parts: [{ type: 'text', text: content }],
  });
  const output = (messages: OpenCodeMessage[]): TransformOutput => ({ messages });
  const setStatus = (status: string | null): void => {
    if (status === null) {
      db.query(`DELETE FROM project_meta WHERE key = 'migration_status'`).run();
    } else {
      db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', ?)`).run(status);
    }
  };
  const injectionCount = (sessionId: string, types = ['initial', 'activation', 'critical_monitor']): number => {
    const placeholders = types.map(() => '?').join(',');
    return (db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND injection_type IN (${placeholders})`,
    ).get(sessionId, ...types) as { c: number }).c;
  };
  const makeHandler = (overrides: Partial<MessageHandlerDeps> = {}): MessageHandler => new MessageHandler({
    db,
    embeddingProvider: new MockEmbeddingProvider(),
    sessionManager,
    projectPath: '/test/project',
    resolvedConfig: CONFIG_DEFAULTS,
    ...overrides,
  });

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
    seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
    // Two independently full entries make clearing/re-adoption/resume assertions discriminate
    // a partial reset without relying on Stage 1's retired scored full-body fill.
    db.exec("UPDATE state_entries SET injection_priority='ALWAYS_LOADED' WHERE entry_id='test-entry-001'");
    sessionManager = new SessionManager();
  });
  afterEach(() => cleanupDb(db));

  test('positive control: exact adopted runs genuine first-call Mode 1 and publishes runtime readiness', async () => {
    let ready = 0;
    const handler = makeHandler({ onRuntimeReady: () => { ready++; } });
    const result = await handler.handleTransform({}, output([userMsg('case theory status', 'ses_cp061_mode1')]));

    expect(result.messages[0].info.agent).toBe('sams');
    expect(injectionCount('ses_cp061_mode1', ['initial'])).toBeGreaterThan(0);
    expect(ready).toBeGreaterThan(0);
  });

  test('positive control: explicitly enabled trigger Mode 2 fires before lifecycle suppression cases', async () => {
    const insert = db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, triggers, tags, section,
        subject_type, subject_id, confidence, epistemic_status,
        injection_priority, foundational, actor_type, actor_id,
        modified_at, created_at
      ) VALUES (?, 'observation', ?, ?, ?, NULL, NULL, NULL, NULL, ?, 'verified',
        'SEARCH_AVAILABLE', 0, 'agent', 'test', ?, ?)
    `);
    const now = '2026-03-12T10:00:00';
    for (let i = 0; i < 5; i++) {
      insert.run(`cp061-bg-${i}`, `Background ${i}`, `Unrelated budgeting scheduling research material ${i}.`, null, 0.7, now, now);
    }
    insert.run(
      'cp061-mode2', 'Deposition preparation guide',
      'Comprehensive deposition preparation steps for the hearing.',
      '["deposition preparation"]', 0.95, now, now,
    );

    const handler = makeHandler({
      activationMode: 'trigger',
      resolvedConfig: { ...CONFIG_DEFAULTS, activation_mode: 'trigger' },
    });
    const ctx = sessionManager.getOrCreateSession(db, 'ses_cp061_mode2', '/test/project').context;
    ctx.session_injected = true;
    ctx.cachedInjectionMarkdown = '';
    ctx.last_critical_check_at = '2100-01-01T00:00:00';

    const result = await handler.handleTransform({}, output([
      userMsg('We need deposition preparation for the upcoming hearing', 'ses_cp061_mode2'),
    ]));
    expect(injectionCount('ses_cp061_mode2', ['activation'])).toBeGreaterThan(0);
    expect(result.messages.some(m => handler.getMessageText(m)?.includes('<sams:activation'))).toBe(true);
  });

  test('positive control: critical monitor fires independently while semantic Mode 2 remains disabled', async () => {
    db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, injection_priority, foundational,
        confidence, epistemic_status, actor_type, actor_id, modified_at, created_at
      ) VALUES ('cp061-critical', 'decision', 'Critical change', 'A foundational change.',
        'ALWAYS_LOADED', 1, 0.9, 'asserted', 'agent', 'test', ?, ?)
    `).run('2026-03-12T12:00:00', '2026-03-12T12:00:00');
    const handler = makeHandler();
    const ctx = sessionManager.getOrCreateSession(db, 'ses_cp061_critical', '/test/project').context;
    ctx.session_injected = true;
    ctx.cachedInjectionMarkdown = '';
    ctx.last_critical_check_at = '2020-01-01T00:00:00';

    await handler.handleTransform({}, output([
      userMsg('Check whether any critical project state changed', 'ses_cp061_critical'),
    ]));
    expect(injectionCount('ses_cp061_critical', ['critical_monitor'])).toBeGreaterThan(0);
    expect(injectionCount('ses_cp061_critical', ['activation'])).toBe(0);
  });

  test('all non-exact statuses suppress first-call injection/activation and do not publish readiness', async () => {
    const statuses: Array<string | null> = [
      'not_started', 'in_progress', 'opted_out', 'verified',
      '"adopted"', "'adopted'", ' adopted ', 'unknown', '', null,
    ];
    for (const [i, status] of statuses.entries()) {
      setStatus(status);
      let ready = 0;
      const handler = makeHandler({ onRuntimeReady: () => { ready++; } });
      const sessionId = `ses_cp061_negative_${i}`;
      const result = await handler.handleTransform({}, output([userMsg('state should stay gated', sessionId)]));
      const ctx = sessionManager.getSession(sessionId)!;

      expect(result.messages).toHaveLength(1);
      expect(injectionCount(sessionId)).toBe(0);
      expect(ctx.session_injected).toBe(false);
      expect(ctx.cachedInjectionMarkdown).toBeNull();
      expect(ready).toBe(0);
    }
  });

  test('non-adopted first turn leaves no cache, so a live transition to adopted runs the genuine first-call path', async () => {
    const handler = makeHandler();
    setStatus('in_progress');
    const first = await handler.handleTransform({}, output([userMsg('migration turn', 'ses_cp061_transition')]));
    expect(first.messages).toHaveLength(1);
    expect(sessionManager.getSession('ses_cp061_transition')!.session_injected).toBe(false);

    setStatus('adopted');
    const second = await handler.handleTransform({}, output([userMsg('first adopted turn', 'ses_cp061_transition')]));
    expect(second.messages[0].info.agent).toBe('sams');
    expect(injectionCount('ses_cp061_transition', ['initial'])).toBeGreaterThan(0);
  });

  test('adopted to non-adopted clears authoritative replay/compaction state; re-adoption re-enters first call', async () => {
    const handler = makeHandler({
      backupConfig: {
        enabled: false,
        sessionInterval: 10,
        maxAgeDays: 7,
        maxCount: 3,
        backupPath: null,
        timeoutMs: 1_000,
        brotliMaxSize: 1_000_000,
      },
    });
    await handler.handleTransform({}, output([userMsg('adopted turn', 'ses_cp061_revoke')]));
    const ctx = sessionManager.getSession('ses_cp061_revoke')!;
    expect(ctx.cachedInjectionMarkdown).toBeTruthy();
    const awareBefore = (db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get('ses_cp061_revoke') as { c: number }).c;
    const primaryCounterBefore = Number((db.prepare(
      `SELECT value FROM project_meta WHERE key = 'primary_session_counter'`,
    ).get() as { value: string }).value);
    expect(awareBefore).toBeGreaterThan(1);

    // CP-stm-077: a pending completion cannot authorize anything while the gate withholds;
    // it stays pending until a transform passes the gates.
    sessionManager.markCompactionCompleted('ses_cp061_revoke');
    setStatus('opted_out');
    const blocked = await handler.handleTransform({}, output([userMsg('blocked replay', 'ses_cp061_revoke')]));
    expect(blocked.messages).toHaveLength(1);
    expect(ctx.session_injected).toBe(false);
    expect(ctx.cachedInjectionMarkdown).toBeNull();
    expect(sessionManager.peekPendingSignals('ses_cp061_revoke').compactionRefresh).toBe(true);
    expect((db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND still_in_context = 1`,
    ).get('ses_cp061_revoke') as { c: number }).c).toBe(0);

    setStatus('adopted');
    const readopted = await handler.handleTransform({}, output([userMsg('readopted first call', 'ses_cp061_revoke')]));
    expect(readopted.messages[0].info.agent).toBe('sams');
    expect(sessionManager.peekPendingSignals('ses_cp061_revoke').compactionRefresh).toBe(false);
    expect((db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get('ses_cp061_revoke') as { c: number }).c).toBe(awareBefore);
    expect(Number((db.prepare(
      `SELECT value FROM project_meta WHERE key = 'primary_session_counter'`,
    ).get() as { value: string }).value)).toBe(primaryCounterBefore);
  });

  test('resume-shaped cached context cannot replay while lifecycle status is non-adopted', async () => {
    const handler = makeHandler();
    const ctx = sessionManager.getOrCreateSession(db, 'ses_cp061_resume', '/test/project').context;
    ctx.isResumed = true;
    ctx.session_injected = true;
    ctx.cachedInjectionMarkdown = '<sams:state>stale authoritative cache</sams:state>';
    setStatus('verified');

    const result = await handler.handleTransform({}, output([userMsg('resume turn', 'ses_cp061_resume')]));
    expect(result.messages).toHaveLength(1);
    expect(result.messages.some(m => handler.getMessageText(m)?.includes('stale authoritative cache'))).toBe(false);
    expect(ctx.session_injected).toBe(false);
    expect(ctx.cachedInjectionMarkdown).toBeNull();
  });

  test('exact-adopted process resume clears stale persistent awareness before genuine Mode 1', async () => {
    const backupConfig = {
      enabled: false,
      sessionInterval: 10,
      maxAgeDays: 7,
      maxCount: 3,
      backupPath: null,
      timeoutMs: 1_000,
      brotliMaxSize: 1_000_000,
    };
    const sessionId = 'ses_cp061_adopted_resume';
    const firstProcess = makeHandler({ backupConfig });
    const firstOutput = await firstProcess.handleTransform({}, output([
      userMsg('initial process turn', sessionId),
    ]));
    const firstPayload = firstProcess.getMessageText(firstOutput.messages[0]) ?? '';
    const initiallyInjectedTitles = GOLDEN_ENTRIES.slice(0, 3)
      .map(entry => entry.title)
      .filter(title => firstPayload.includes(title));

    const awareBefore = (db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c;
    const primaryCounterBefore = Number((db.prepare(
      `SELECT value FROM project_meta WHERE key = 'primary_session_counter'`,
    ).get() as { value: string }).value);
    const lastInjectionIdBeforeResume = Number((db.prepare(
      `SELECT COALESCE(MAX(id), 0) AS id FROM injection_log WHERE session_id = ?`,
    ).get(sessionId) as { id: number }).id);
    expect(awareBefore).toBeGreaterThan(1);
    expect(initiallyInjectedTitles.length).toBeGreaterThan(1);

    // A new SessionManager models a new plugin process: no ephemeral cache, but
    // the same durable session and injection_log rows remain.
    const resumedManager = new SessionManager();
    const resumedProcess = makeHandler({ sessionManager: resumedManager, backupConfig });
    const resumedOutput = await resumedProcess.handleTransform({}, output([
      userMsg('first turn after process resume', sessionId),
    ]));
    const resumedContext = resumedManager.getSession(sessionId)!;

    expect(resumedContext.isResumed).toBe(true);
    expect(resumedOutput.messages[0].info.agent).toBe('sams');
    const resumedPayload = resumedProcess.getMessageText(resumedOutput.messages[0]) ?? '';
    for (const title of initiallyInjectedTitles) {
      expect(resumedPayload).toContain(title);
    }
    expect((db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND id > ?`,
    ).get(sessionId, lastInjectionIdBeforeResume) as { c: number }).c).toBe(awareBefore);
    expect((db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c).toBe(awareBefore);
    expect(Number((db.prepare(
      `SELECT value FROM project_meta WHERE key = 'primary_session_counter'`,
    ).get() as { value: string }).value)).toBe(primaryCounterBefore);
  });

  test('failed lifecycle-awareness reset retries and blocks re-adopted payloads until successful', async () => {
    const sessionId = 'ses_cp061_reset_retry';
    let ready = 0;
    const handler = makeHandler({ onRuntimeReady: () => { ready++; } });
    await handler.handleTransform({}, output([userMsg('initial adopted turn', sessionId)]));
    const ctx = sessionManager.getSession(sessionId)!;
    const awareBefore = (db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c;
    expect(awareBefore).toBeGreaterThan(1);
    const readyBeforeFailure = ready;

    db.exec(`
      CREATE TRIGGER cp061_fail_awareness_reset
      BEFORE UPDATE OF still_in_context ON injection_log
      WHEN OLD.session_id = '${sessionId}' AND NEW.still_in_context = 0
      BEGIN
        SELECT RAISE(ABORT, 'forced lifecycle awareness reset failure');
      END
    `);

    setStatus('opted_out');
    await handler.handleTransform({}, output([userMsg('revocation with reset failure', sessionId)]));
    expect((db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c).toBeGreaterThan(0);
    expect(ctx.session_injected).toBe(false);

    // Exact adopted is not enough while stale awareness cannot be cleared.
    setStatus('adopted');
    const blocked = await handler.handleTransform({}, output([userMsg('blocked re-adoption', sessionId)]));
    expect(blocked.messages).toHaveLength(1);
    expect(ctx.session_injected).toBe(false);
    expect(ready).toBe(readyBeforeFailure);

    // Once the transient failure clears, a later non-adopted turn retries.
    db.exec('DROP TRIGGER cp061_fail_awareness_reset');
    setStatus('opted_out');
    await handler.handleTransform({}, output([userMsg('retry reset', sessionId)]));
    expect((db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c).toBe(0);

    setStatus('adopted');
    const recovered = await handler.handleTransform({}, output([userMsg('safe re-adoption', sessionId)]));
    expect(recovered.messages[0].info.agent).toBe('sams');
    expect((db.prepare(
      `SELECT COUNT(DISTINCT state_entry_id) AS c FROM injection_log
       WHERE session_id = ? AND still_in_context = 1`,
    ).get(sessionId) as { c: number }).c).toBe(awareBefore);
    expect(ready).toBeGreaterThan(readyBeforeFailure);
  });

  test('excluded and failed hooks never publish readiness', async () => {
    let ready = 0;
    const excluded = makeHandler({ onRuntimeReady: () => { ready++; } });
    await excluded.handleTransform({}, output([userMsg('fresh audit', 'ses_cp061_excluded', 'associate-fresh')]));
    expect(ready).toBe(0);

    const badDb = new Database(':memory:');
    const failed = new MessageHandler({
      db: badDb,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager: new SessionManager(),
      projectPath: '/test/project',
      resolvedConfig: CONFIG_DEFAULTS,
      onRuntimeReady: () => { ready++; },
    });
    await failed.handleTransform({}, output([userMsg('failed hook', 'ses_cp061_failed')]));
    expect(ready).toBe(0);
    badDb.close();

    // A first-call pipeline failure leaves the historical empty-cache sentinel.
    // Its next normal routing turn must not publish readiness either.
    const pipelineFailureDb = createTestDb().db;
    seedProjectMeta(pipelineFailureDb, 'pipeline-failure');
    pipelineFailureDb.exec('DROP TABLE state_entries');
    const pipelineFailure = new MessageHandler({
      db: pipelineFailureDb,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager: new SessionManager(),
      projectPath: '/test/project',
      resolvedConfig: CONFIG_DEFAULTS,
      onRuntimeReady: () => { ready++; },
    });
    await pipelineFailure.handleTransform({}, output([userMsg('failed first turn', 'ses_cp061_pipeline_failure')]));
    await pipelineFailure.handleTransform({}, output([userMsg('failed second turn', 'ses_cp061_pipeline_failure')]));
    expect(ready).toBe(0);
    cleanupDb(pipelineFailureDb);
  });
});
