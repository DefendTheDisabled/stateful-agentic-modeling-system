/**
 * CP-stm-126 C2 / ledger C10–C11: the v2 native reader of one session's assistant replies, the only runtime
 * `HostSessionReader`. Per-session reads use S9 (`session.messages`, ascending), never the bulk SQL handle
 * (session-db.ts). Read-only, one session per call; a failure yields `unavailable` and the row is recorded unknown.
 *
 * Rows copied into a session are not work done there (lead's answers Q2, CP §4.1):
 * - a managed-context handover copy carries text-valued `metadata.acf.copyOf` (core/src/acf/context/handover.ts);
 * - a fork copies the parent's settled rows under IDs `${fromEvent(forkEvent)}_${seq}` with their original times
 *   (core/src/session/projector.ts:197,229). In a forked session (Session.Info.fork), a row created before the session
 *   itself is a copy; at the session's own creation millisecond, a row with the fork-copy ID shape is a copy and any
 *   other row is not. A genuine reply cannot predate its session, and native replies carry no `_<seq>` suffix.
 * Zero usage is not used to tell copies apart: an interrupted genuine reply can also record zero.
 */
import type { Context, EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import type { HostReply, HostSessionReader } from '../../session/served-model.js';
import { record } from './normalize.js';
import { forkCopy } from './fork.js';
import { sourceFailure } from './source-status.js';

const count = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** True for a row copied into this session from elsewhere. `forkCreated` is the forked session's creation, else undefined. */
export function copiedRow(row: Pick<EncodedSessionMessage, 'id' | 'metadata' | 'time'>, forkCreated: number | undefined): boolean {
  if (typeof record(row.metadata?.acf)?.copyOf === 'string') return true;
  if (forkCreated === undefined) return false;
  return row.time.created < forkCreated || (row.time.created === forkCreated && forkCopy(row.id) !== undefined);
}

/** One encoded assistant row as reply facts; null for any other row type or an unreadable model reference. */
export function replyOf(row: EncodedSessionMessage, forkCreated: number | undefined): HostReply | null {
  if (row.type !== 'assistant') return null;
  const model = record(row.model), tokens = record(row.tokens);
  if (!model || typeof model.providerID !== 'string' || typeof model.id !== 'string' || typeof row.agent !== 'string') return null;
  // The v1->v2 importer writes "default" for a missing v1 variant: normalization, not a recorded choice.
  const variant = typeof model.variant === 'string' && model.variant && model.variant !== 'default' ? model.variant : null;
  return { agent: row.agent, providerID: model.providerID, modelID: model.id, variant,
    outputTokens: count(tokens?.output), reasoningTokens: count(tokens?.reasoning),
    createdMs: row.time.created, copied: copiedRow(row, forkCreated) };
}

export function servedModelReader(session: Pick<Context['session'], 'get' | 'messages'>): HostSessionReader {
  return {
    async assistantReplies(sessionId, upToMs) {
      if (typeof session.messages !== 'function') return { status: 'unavailable', reason: 'S9 absent on this host' };
      let info: SessionInfo;
      try { info = await session.get({ sessionID: sessionId }); }
      catch (error) { return { status: 'unavailable', reason: `session ${sessionId} not found or unreadable: ${sourceFailure(error)}` }; }
      if (info?.id !== sessionId) return { status: 'unavailable', reason: 'session.get identity mismatch' };
      const forkCreated = info.fork ? info.time?.created : undefined;
      if (info.fork && typeof forkCreated !== 'number') return { status: 'unavailable', reason: 'forked session without a creation time' };
      let rows: readonly EncodedSessionMessage[];
      try { rows = await session.messages({ sessionID: sessionId, order: 'asc', type: 'assistant' }); }
      catch (error) { return { status: 'unavailable', reason: sourceFailure(error) }; }
      // Do not turn an unreadable page into an empty history.
      if (!Array.isArray(rows)) return { status: 'unavailable', reason: 'S9 did not return an encoded message array' };
      const replies: HostReply[] = [];
      for (const row of rows) {
        const reply = replyOf(row, forkCreated);
        if (reply && reply.createdMs <= upToMs) replies.push(reply);
      }
      return { status: 'ok', replies };
    },
  };
}
