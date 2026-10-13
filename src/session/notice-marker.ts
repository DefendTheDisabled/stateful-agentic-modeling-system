/**
 * CP-stm-078 §4.9 — reading OpenCode's stored notices correctly.
 *
 * A stored notice (CP-ctx-065 H1; CP-ocp-048 §3.1) is a user-role message record carrying
 * `notice: { producer, key, kind }`. It is model input, but never a turn and never the
 * user's instruction. The marker — never part flags — identifies one, from any producer
 * and of either kind. SAMS's readers that pick "the latest user message" or index
 * conversation text skip it; raw history and `session_read` still show it.
 *
 * The SQL readers in `session-access.ts` and `session-embeddings.ts` apply the same rule as
 * `json_extract(<message>.data, '$.notice') IS NOT NULL` (true for neither a missing marker
 * nor JSON null, matching `isStoredNotice`).
 */

interface MessageInfoLike {
  role?: unknown;
  agent?: unknown;
  notice?: unknown;
}

interface PartLike {
  type?: unknown;
  text?: unknown;
  synthetic?: unknown;
  ignored?: unknown;
}

/** OpenCode's own predicate (`isNotice`, `packages/core/src/session/closure-record.ts`). */
export function isStoredNotice(info: MessageInfoLike | null | undefined): boolean {
  return info?.role === 'user' && info.notice !== undefined && info.notice !== null;
}

/**
 * A user message that a person or agent sent: role user, not a stored notice, and not one
 * of SAMS's own request-only messages (`agent: 'sams'`, `createInjectionMessage`).
 */
export function isAuthoredUserMessage(info: MessageInfoLike | null | undefined): boolean {
  return info?.role === 'user' && !isStoredNotice(info) && info.agent !== 'sams';
}

/** Text a person or agent wrote: a non-empty text part that is neither synthetic nor ignored. */
export function isUserWrittenTextPart(part: PartLike | null | undefined): boolean {
  return part?.type === 'text'
    && typeof part.text === 'string'
    && part.text.length > 0
    && part.synthetic !== true
    && part.ignored !== true;
}
