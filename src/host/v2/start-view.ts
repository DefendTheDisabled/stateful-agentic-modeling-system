import { parseStartSelectionMs } from '../../session/stored-history.js';
import { minimalStartKey } from './notices.js';

export interface StartRecognition {
  owns(sessionID: string, key: string): boolean;
  generation(): string;
  snapshot?<T>(read: () => T): T;
}

/** Raw Core rows stay immutable. Only the query projection depends on the local DB.
 * The broad local clock deliberately invalidates on unrelated writes too: neither
 * Core's revision nor this module's writer calls can witness every provenance edit. */
export function startView<T extends { id: string; key: string; kind: string }>(
  raw: readonly T[], sessionID: string, afterCompleted: (notice: T) => boolean, epochId: string, policy?: StartRecognition, floor?: number,
) {
  const contexts = new Set(raw.filter(notice => notice.kind === 'context').map(notice => notice.id));
  type Facts = { generation: string; notices: readonly T[]; foreign: Set<string>; minimal: boolean;
    presence: { present: boolean; boundMs: number | null; epochId: string } };
  let cached: Facts | undefined;
  const query = (): Facts => {
    const clock = policy?.generation() ?? 'raw';
    const generation = floor === undefined ? clock : JSON.stringify([clock, floor]);
    if (cached?.generation === generation) return cached;
    const read = (): Facts => {
      const foreign = new Set(raw.filter(notice => notice.kind === 'context' && policy && !policy.owns(sessionID, notice.key)).map(notice => notice.id));
      const notices = raw.filter(notice => !foreign.has(notice.id));
      const starts = notices.filter(notice => notice.kind === 'context' && !minimalStartKey(notice.key));
      return { generation, notices, foreign,
        minimal: notices.some(notice => notice.kind === 'context' && minimalStartKey(notice.key) && afterCompleted(notice)),
        presence: { present: starts.some(notice => afterCompleted(notice)
          && (floor === undefined || (parseStartSelectionMs(notice.key) ?? -Infinity) >= floor)),
          boundMs: starts.map(notice => parseStartSelectionMs(notice.key)).find(ms => ms !== null) ?? null, epochId } };
    };
    // A miss reads one synchronous local-DB snapshot, never mixed ownership from
    // another connection's transaction. No read transaction spans a hook await.
    return cached = policy?.snapshot ? policy.snapshot(read) : read();
  };
  return { query, allows: (id: string) => !contexts.has(id) || !query().foreign.has(id),
    epoch: (revision: string) => policy || floor !== undefined ? JSON.stringify([revision, query().generation]) : revision };
}
