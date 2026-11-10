import type { Context, SessionEvent } from '@sams/opencode-v2';
import type { SessionManager } from '../../plugin/session.js';
import type { Activation } from './activation.js';
import { ownsSession } from './identity.js';
import { record } from './normalize.js';

const handled = new Set(['session.created', 'session.compaction.ended', 'session.revert.committed', 'session.forked', 'session.deleted', 'session.moved', 'session.instructions.refreshed']);
const indexed = new Set([...handled,'session.inbox.delivered','session.synthetic','session.text.ended','session.step.ended','session.step.failed','session.message.content.updated','session.context.handover']);

export interface EventEffects {
  history: { markStale(sessionID: string): void; forget?(sessionID: string): void; noteRefresh(sessionID: string, created: number): void };
  manager: SessionManager;
  created(event: Extract<SessionEvent, { type: 'session.created' }>): void | Promise<void>;
  refresh(sessionID: string): Promise<void>;
  removed?(sessionID: string): void;
  knownSession?(sessionID: string): boolean;
  index?(sessionID:string): void;
  moved?(sessionID: string): void | Promise<void>;
  /** P3c fork recovery (work.ts/fork.ts); never delegated-child classification. */
  forked?(event: Extract<SessionEvent, { type: 'session.forked' }>): void | Promise<void>;
}

export function registerEvents(context: Context, activation: Activation, effects: EventEffects) {
  const report = (error: unknown) => {
    try { activation.record('event-consumer-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
  };
  const handle = async (input: unknown): Promise<void> => {
    const event = record(input), data = record(event?.data), location = record(event?.location);
    if (!activation.admitting || !event || !data || typeof data.sessionID !== 'string') return;
    if (!handled.has(String(event.type)) && !(effects.index && indexed.has(String(event.type)))) return;
    // session.moved names its destination in data.location. Its bus envelope may
    // still be the source Location, so never route destination work by that envelope.
    const placement = event.type === 'session.moved' ? record(data.location) : location;
    if (event.type === 'session.moved' && typeof placement?.directory !== 'string') return;
    const ref = placement && typeof placement.directory === 'string'
      ? { directory: placement.directory, ...(typeof placement.workspaceID === 'string' ? { workspaceID: placement.workspaceID } : {}) }
      : undefined;
    const deletion = event.type === 'session.deleted';
    // A contradictory location never grants foreign lifecycle effects. Native HTTP deletion
    // may be location-less AFTER deleting Session.Info; permit already-owned local lifecycle cleanup.
    // The index-only branch below separately proves its stored-source write/absence authority.
    const foreignDeletion = deletion && location
      && (!ref || ref.directory !== context.location.directory || ref.workspaceID !== context.location.workspaceID);
    const owned = foreignDeletion ? false
      : deletion && !ref ? effects.knownSession?.(data.sessionID) === true : await ownsSession(context, data.sessionID, ref);
    if (!activation.admitting) return;
    if (!owned) {
      // A known-own published prefix may still exist after a move. Re-evaluate its safety,
      // without running foreign history/lifecycle effects or granting foreign write admission.
      if (indexed.has(String(event.type)) && effects.knownSession?.(data.sessionID)) effects.index?.(data.sessionID);
      return;
    }
    if (indexed.has(String(event.type))) effects.index?.(data.sessionID);
    const accepted = input as SessionEvent;
    switch (accepted.type) {
      case 'session.created': await effects.created(accepted); break;
      case 'session.forked': await effects.forked?.(accepted); break;
      case 'session.moved': await effects.moved?.(data.sessionID); break;
      case 'session.instructions.refreshed':
        if (!Number.isFinite(accepted.created)) break;
        effects.history.noteRefresh(data.sessionID, accepted.created);
        effects.history.markStale(data.sessionID);
        await effects.refresh(data.sessionID); break;
      case 'session.deleted':
        effects.history.markStale(data.sessionID);
        effects.manager.markHistoryRemoval(data.sessionID);
        effects.removed?.(data.sessionID);
        break;
      case 'session.compaction.ended':
      case 'session.revert.committed':
        // Revert re-derives even if a Core reply accidentally reuses a revision.
        if (accepted.type === 'session.revert.committed') effects.history.forget?.(data.sessionID);
        effects.history.markStale(data.sessionID);
        if (accepted.type === 'session.compaction.ended') effects.manager.markCompactionCompleted(data.sessionID);
        else effects.manager.markHistoryRemoval(data.sessionID);
        await effects.refresh(data.sessionID);
        break;
    }
  };
  // Do not await event work in the reader: a later invalidation must reach an earlier handler's await.
  const done = activation.run('event-consumer', async () => {
    try {
      for await (const event of context.event.subscribe({ signal: activation.abort.signal })) {
        if (!activation.admitting) break;
        // The global stream includes token/progress traffic. Do not allocate an owned
        // operation (and resource leases) for events that cannot cause SAMS work.
        if (!handled.has(String(record(event)?.type)) && !(effects.index && indexed.has(String(record(event)?.type)))) continue;
        void activation.run('event', () => handle(event)).catch(report);
      }
    } catch (error) { if (!activation.abort.signal.aborted) report(error); }
  }).catch(report);
  return { handle, done };
}
