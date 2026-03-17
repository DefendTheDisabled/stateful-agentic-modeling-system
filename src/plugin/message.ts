/**
 * Module 8 — Message Handler (§2.7)
 * Handles messages.transform hook for Mode 1 injection and Mode 2 activation.
 *
 * ⚠ messages.transform is self-sufficient for session detection (HM-07-002)
 * ⚠ Idempotency — check for existing injection before adding (HM-08-002)
 * ⚠ First call → Mode 1 injection. Subsequent → Mode 2 activation.
 * ⚠ Post-compaction: detect missing <sams:state markers → reset → re-inject
 * ⚠ Mode 2 is notification, NOT injection (HM-05-008)
 */

import { Database } from 'bun:sqlite';
import type {
  EmbeddingProvider,
  SessionContext,
  ActivationResult,
  GetContextOutput,
  InjectionEntry,
} from '../types.js';
import { getContext } from '../injection/pipeline.js';
import { checkActivation, resetInjectionLogForCompaction } from '../activation/engine.js';
import { shouldRunMaintenance, runProgrammaticMaintenance } from '../lifecycle/maintenance.js';
import { SessionManager } from './session.js';

// ─── Types ───────────────────────────────────────────────────

/** Minimal message shape expected from messages.transform */
export interface TransformMessage {
  role: string;
  content: string | TransformContentPart[];
  info?: {
    sessionID?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Content part shape (for multi-part messages) */
interface TransformContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/** Transform output as passed by the hook system */
export interface TransformOutput {
  messages: TransformMessage[];
  [key: string]: unknown;
}

/** Core dependencies injected into the MessageHandler */
export interface MessageHandlerDeps {
  db: Database;
  embeddingProvider: EmbeddingProvider | null;
  sessionManager: SessionManager;
  projectPath: string;
  /** Read-only connection to OpenCode session DB (for session indexing maintenance) */
  sessionDb?: Database | null;
  /** Whether sqlite-vec extension is available */
  vecAvailable?: boolean;
}

// ─── MessageHandler ─────────────────────────────────────────

/**
 * Handles the messages.transform hook — injection, activation, post-compaction re-injection.
 *
 * Flow per §2.7:
 * 1. Extract sessionId from output.messages[0]?.info?.sessionID
 * 2. Get/create session context (self-sufficient — HM-07-002)
 * 3. Update last_activity_at
 * 4. First call (session_injected === false):
 *    a. Run injection (Mode 1 — sams_get_context)
 *    b. Check maintenance: shouldRunMaintenance(sessionIndex) → runProgrammaticMaintenance
 *    c. Mark session_injected = true
 *    d. Prepend injection content to system message
 * 5. Subsequent calls:
 *    a. Check for post-compaction re-injection need
 *    b. Run activation: checkActivation(db, message, role, sessionContext, recentMessages)
 *    c. If activation fires: append notification to messages
 * 6. Return modified output
 */
export class MessageHandler {
  private readonly deps: MessageHandlerDeps;

  constructor(deps: MessageHandlerDeps) {
    this.deps = deps;
  }

  /**
   * Process messages.transform: Mode 1 injection (first call) + Mode 2 activation (subsequent).
   * Returns modified output with injected/activation content.
   */
  async handleTransform(
    _input: Record<string, unknown>,
    output: TransformOutput,
  ): Promise<TransformOutput> {
    const messages = output.messages;

    // ─── Guard: empty messages ──────────────────────
    if (!messages || messages.length === 0) {
      return output;
    }

    // ─── Extract sessionId (HM-07-002) ─────────────
    const sessionId = this.extractSessionId(messages);
    if (!sessionId) {
      // No sessionId available — cannot manage session context
      return output;
    }

    // ─── Get or create session context ─────────────
    const { context, isNew } = this.deps.sessionManager.getOrCreateSession(
      this.deps.db,
      sessionId,
      this.deps.projectPath,
    );

    // Update last_activity_at (with periodic DB flush)
    this.deps.sessionManager.updateLastActivity(sessionId, this.deps.db);

    // Increment message count (turn number)
    context.message_count = (context.message_count ?? 0) + 1;

    // ─── First call: Mode 1 injection ──────────────
    if (!context.session_injected) {
      return await this.handleFirstCall(output, context);
    }

    // ─── Subsequent calls ──────────────────────────
    // Check for post-compaction re-injection need
    if (this.needsReInjection(messages)) {
      return await this.handlePostCompaction(output, context);
    }

    // Run Mode 2 activation check
    return await this.handleActivation(output, context, messages);
  }

  /**
   * Extract session ID from messages.
   * Per §2.7: `output.messages[0].info.sessionID`
   * Uses runtime property access since type declarations may not include it.
   */
  private extractSessionId(messages: TransformMessage[]): string | null {
    if (messages.length === 0) return null;

    const firstMessage = messages[0];
    // Runtime property access — may not be in type declarations (§2.7)
    const info = (firstMessage as any)?.info;
    if (info?.sessionID) {
      return String(info.sessionID);
    }

    return null;
  }

  /**
   * Handle first messages.transform call for a session — Mode 1 injection.
   * Steps per §2.7, §6.5, and §3.16 step 1c:
   * 1. Check/run maintenance (BEFORE injection per SPEC §3.16 step 1c)
   * 2. Run injection pipeline (getContext)
   * 3. Mark session_injected = true
   * 4. Prepend injection to messages
   */
  private async handleFirstCall(
    output: TransformOutput,
    context: SessionContext,
  ): Promise<TransformOutput> {
    try {
      // 1. Check/run maintenance BEFORE injection (§3.16 step 1c)
      if (shouldRunMaintenance(context.session_index)) {
        try {
          await runProgrammaticMaintenance(
            this.deps.db,
            context.session_index,
            {
              embeddingProvider: this.deps.embeddingProvider,
              sessionDb: this.deps.sessionDb,
              vecAvailable: this.deps.vecAvailable,
            },
          );
        } catch (err) {
          console.warn('[SAMS] Maintenance error:', err instanceof Error ? err.message : String(err));
        }
      }

      // 2. Run injection pipeline (Mode 1)
      const projectId = this.resolveProjectId();
      const injectionResult = await getContext(
        this.deps.db,
        {
          project_id: projectId,
          session_id: context.session_id,
          user_prompt: this.extractLatestUserPrompt(output.messages),
        },
        this.deps.embeddingProvider ?? undefined,
        context,
      );

      // 3. Mark session_injected
      context.session_injected = true;

      // Update session counters
      context.entries_loaded = injectionResult.metadata.tier_1_entries +
        injectionResult.metadata.tier_2_entries;

      // 4. Prepend injection content to messages
      const injectionMarkdown = this.formatInjectionPayload(injectionResult);
      if (injectionMarkdown) {
        output.messages = [
          this.createSystemMessage(injectionMarkdown),
          ...output.messages,
        ];
      }
    } catch (err) {
      console.error('[SAMS] Injection error:', err instanceof Error ? err.message : String(err));
      // Even on error, mark injected to prevent repeated failures
      context.session_injected = true;
    }

    return output;
  }

  /**
   * Handle post-compaction re-injection (§2.7 Post-compaction re-injection).
   * Detects compaction by checking if <sams:state markers are missing from messages.
   */
  private async handlePostCompaction(
    output: TransformOutput,
    context: SessionContext,
  ): Promise<TransformOutput> {
    try {
      // Step 1: Reset injection_log (HM-05-006)
      resetInjectionLogForCompaction(this.deps.db, context.session_id);

      // Step 2: Re-run Mode 1 injection
      const projectId = this.resolveProjectId();
      const injectionResult = await getContext(
        this.deps.db,
        {
          project_id: projectId,
          session_id: context.session_id,
          user_prompt: this.extractLatestUserPrompt(output.messages),
        },
        this.deps.embeddingProvider ?? undefined,
        context,
      );

      // Step 3: Prepend re-injection
      const injectionMarkdown = this.formatInjectionPayload(injectionResult);
      if (injectionMarkdown) {
        output.messages = [
          this.createSystemMessage(injectionMarkdown),
          ...output.messages,
        ];
      }
    } catch (err) {
      console.error('[SAMS] Post-compaction re-injection error:', err instanceof Error ? err.message : String(err));
    }

    return output;
  }

  /**
   * Handle Mode 2 activation check on subsequent messages.transform calls.
   * Per §6.11: Runs activation check, appends notification if triggered.
   */
  private async handleActivation(
    output: TransformOutput,
    context: SessionContext,
    messages: TransformMessage[],
  ): Promise<TransformOutput> {
    // Find the latest user message
    const latestUserMessage = this.findLatestUserMessage(messages);
    if (!latestUserMessage) {
      return output;
    }

    const messageText = this.getMessageText(latestUserMessage);
    if (!messageText) {
      return output;
    }

    // Build recent messages from sliding window
    const recentMessages = this.getRecentUserMessages(messages);

    try {
      const result = await checkActivation(
        this.deps.db,
        messageText,
        'user',
        context,
        recentMessages,
      );

      if (result?.activated && result.notification_text) {
        // Append activation notification to messages (Mode 2 — notification, HM-05-008)
        output.messages = [
          ...output.messages,
          this.createSystemMessage(result.notification_text),
        ];
      }
    } catch (err) {
      console.warn('[SAMS] Activation error:', err instanceof Error ? err.message : String(err));
    }

    return output;
  }

  /**
   * Check if re-injection is needed after compaction.
   * Detects by absence of <sams:state markers in message array.
   * Per §2.7: If session_injected is true but markers are absent, compaction occurred.
   */
  private needsReInjection(messages: TransformMessage[]): boolean {
    for (const msg of messages) {
      const text = this.getMessageText(msg);
      if (text && text.includes('<sams:state')) {
        return false; // Markers present — no re-injection needed
      }
    }
    return true; // Markers absent — compaction likely occurred
  }

  /** Extract the latest user prompt from the message array */
  private extractLatestUserPrompt(messages: TransformMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        return this.getMessageText(messages[i]) ?? undefined;
      }
    }
    return undefined;
  }

  /** Find the latest user message */
  private findLatestUserMessage(messages: TransformMessage[]): TransformMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        return messages[i];
      }
    }
    return null;
  }

  /** Get recent user messages for activation sliding window */
  private getRecentUserMessages(messages: TransformMessage[]): string[] {
    const userMessages: string[] = [];
    for (const msg of messages) {
      if (msg.role === 'user') {
        const text = this.getMessageText(msg);
        if (text) {
          userMessages.push(text);
        }
      }
    }
    // Return last N messages (activation engine handles window size)
    return userMessages;
  }

  /** Extract text content from a message (handles string and multi-part content) */
  private getMessageText(msg: TransformMessage): string | null {
    if (typeof msg.content === 'string') {
      return msg.content;
    }
    if (Array.isArray(msg.content)) {
      return msg.content
        .filter(part => part.type === 'text' && part.text)
        .map(part => part.text!)
        .join('\n');
    }
    return null;
  }

  /**
   * Format injection payload as markdown with <sams:state> wrapping (Contract C).
   * Per HM-04-001: Only Contract C does XML wrapping.
   */
  private formatInjectionPayload(result: GetContextOutput): string | null {
    const entries = [
      ...(result.tier_1_content || []),
      ...(result.tier_2_content || []),
    ];

    if (entries.length === 0 && !result.metadata.cold_start) {
      return null;
    }

    const parts: string[] = [];
    parts.push(`<sams:state project="${result.metadata.project_name}" session="${result.metadata.session_boundary ?? 'new'}" entries="${entries.length}">`);

    // Delta summary if available
    if (result.delta_summary) {
      parts.push(`## Changes Since Last Session`);
      parts.push(`New: ${result.delta_summary.new_entries}, Updated: ${result.delta_summary.updated_entries}, Superseded: ${result.delta_summary.superseded_entries}`);
      for (const d of result.delta_summary.details.slice(0, 5)) {
        parts.push(`- ${d.change_type}: ${d.title ?? d.entry_id} (${d.type})`);
      }
    }

    // Entries
    for (const entry of entries) {
      parts.push('');
      parts.push(`### ${entry.title ?? entry.entry_id} [${entry.type}]`);
      if (entry.section) parts.push(`Section: ${entry.section}`);
      parts.push(entry.content);
    }

    // Available state index
    if (result.available_state_index && result.available_state_index.length > 0) {
      parts.push('');
      parts.push('## Available State (not loaded)');
      for (const item of result.available_state_index.slice(0, 10)) {
        parts.push(`- ${item.title ?? item.entry_id}: ${item.preview} (~${item.estimated_tokens ?? '?'} tokens)`);
      }
    }

    // Notifications
    if (result.notifications && result.notifications.length > 0) {
      parts.push('');
      parts.push('## Cross-Project Notifications');
      for (const n of result.notifications) {
        parts.push(`- [${n.type}] from ${n.from_project}: ${n.content}`);
      }
    }

    parts.push('</sams:state>');

    return parts.join('\n');
  }

  /**
   * Resolve a clean project identifier for injection metadata.
   * Looks up project_name from project_meta, falls back to directory name from path.
   */
  private resolveProjectId(): string {
    try {
      const row = this.deps.db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'project_name'`
      ).get();
      if (row?.value) return row.value;
    } catch { /* fall through to path extraction */ }

    // Fallback: extract directory name from project path
    const parts = this.deps.projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts[parts.length - 1] ?? 'unknown';
  }

  /** Create a system-role message for injection/notification */
  private createSystemMessage(content: string): TransformMessage {
    return {
      role: 'system',
      content,
    };
  }
}
