import type { Context, SessionPrompt } from '@sams/opencode-v2';
import type { HistoryDeps } from './history.js';
import type { NoticeStoreInput, NoticeStoreResult } from '../../plugin/message.js';
import type { Activation } from './activation.js';

/** Minimal facts are context notices, but cannot satisfy an adopted full-state selection. */
export const MINIMAL_START_PREFIX = 'minimal:';
export const minimalStartKey = (key: string) => key.startsWith(MINIMAL_START_PREFIX);

export function attachAdmission(event: SessionPrompt, notices: readonly NoticeStoreInput[]): void {
  for (const { text, producer, key, kind } of notices) {
    event.notices.push({ text, stored_notice: { producer, key, kind: kind ?? 'context' } });
  }
}

/** A CP-060 success returns an inbox item. Only the hook-entry history can prove a stored row. */
export function noticeWriter(context: Context, sessionID: string, deps: HistoryDeps,
  activation: Pick<Activation, 'admitting' | 'abort'>, onPending?: (notice: NoticeStoreInput) => void) {
  const accepted: NoticeStoreInput[] = [];
  const store = async (notice: NoticeStoreInput): Promise<NoticeStoreResult> => {
    // Cleanup may begin while the shared handler is still selecting. Never enqueue from its predecessor.
    if (!activation.admitting || activation.abort.signal.aborted) return 'refused';
    const read = deps.readHistory!(sessionID, [], { storeOnly: true });
    if (read.status !== 'available') return 'refused';
    if (read.storedSnapshot.noticeKeys.has(notice.key)) return 'existing';
    await context.session.synthetic({ sessionID, text: notice.text,
      metadata: { stored_notice: { producer: notice.producer, key: notice.key, kind: notice.kind ?? 'event' } } });
    onPending?.(notice);
    accepted.push(notice);
    return 'pending';
  };
  return { store, accepted };
}

/** The context handler in work.ts reads the host's notices.requestOnly policy; absent policy defaults to allow. */
export type NoticePolicy = 'allow' | 'refuse';
export const tailMessage = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });

export function startFallback(tail: unknown, accepted: readonly NoticeStoreInput[], policy: NoticePolicy): void {
  if (policy !== 'allow' || !Array.isArray(tail)) return;
  const start = accepted.find(notice => notice.kind === 'context');
  if (start) tail.push(tailMessage(start.text));
}
