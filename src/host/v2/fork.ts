/**
 * CP107 P3c (L-C22; v0.5.2 change 2 / V5-3). A fork inherits SAMS delivery records through
 * MessageHandler.handleSessionForked, which copies the parent's settled rows (copyForkRows) and,
 * under a store-only view, leaves their held/saved flags for the child's first served request to
 * reconcile. Only S11 proves an unkeyed row map. Recovery uses copied notice keys; unkeyed carriers
 * remain explicitly unknown because S9 exposes no source-history incarnation witness.
 * A fork is never delegation: Session.Info.fork is not parentID, and nothing here touches ancestry.
 */
import type { Context, SessionFork, SessionInfo } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../plugin/index.js';
import { readRecordedCarriers } from '../../injection/held-state.js';
import { hasAdoptedLifecycleAuthority, readMigrationStatus } from '../../plugin/lifecycle-authority.js';
import type { Activation } from './activation.js';
import type { HistoryDeps } from './history.js';

/**
 * Core schema/identifier.ts:34-37 and session/projector.ts:187,213-216 (c851dd742d): a fork copy's ID is
 * `${fromEvent(forkEvent)}_${seq}`. This proves copy origin, NOT a current parent's row identity:
 * remove/import and the legacy migration can reuse seq under the same session ID (ISC 11710).
 */
const COPY = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;
export function forkCopy(id: string): { base: string; seq: number } | undefined {
  const match = COPY.exec(id);
  const seq = match ? Number(match[2]) : NaN;
  return match && Number.isSafeInteger(seq) ? { base: match[1], seq } : undefined;
}

/** 'event' (session.forked) is the only source after which SAMS writes nothing, so only it may wait. */
export type ForkSource = 'S11' | 'event' | 'prompt' | 'context' | 'refresh';

/** One settlement per child per activation; durable idempotence is copyForkRows' own non-empty-target refusal. */
export function forkSettlement(context: Context, activation: Activation, state: SAMSPluginState) {
  const settled = new Set<string>();
  const record = (event: string, detail: Record<string, unknown>) => {
    try { activation.record(event, { owner: activation.owner, ...detail }); } catch { /* diagnostics only */ }
  };
  const has = (recorded: { noticeKeys: string[]; carrierIds: string[] }) => recorded.noticeKeys.length + recorded.carrierIds.length > 0;

  /**
   * Attempt settlement before these hooks write their own notices. Any target delivery rows make the copy
   * refuse; a tool retrieval can therefore close inheritance after a boundary could not settle.
   * `exact` is S11's map. Without it, a boundary accepts unknown carriers; the event defers to S11 or that boundary.
   * `entry` is resolved only when something could be inherited, so a no-op fork costs no S9 read.
   */
  async function settle(session: SessionInfo, entry: HistoryDeps | (() => Promise<HistoryDeps>), source: ForkSource,
    exact?: Record<string, string>): Promise<void> {
    const child = session.id, parentID = session.fork?.sessionID;
    if (!parentID || (settled.has(child) && !exact)) return;
    const db = state.db;
    if (!db || !state.resolvedConfig.hook_enabled || !state.messageHandler) return;
    if (!hasAdoptedLifecycleAuthority(readMigrationStatus(db))) return; // retried once adopted, as v1 copied nothing
    if (has(readRecordedCarriers(db, child))) { settled.add(child); return; }
    const parent = readRecordedCarriers(db, parentID);
    if (!has(parent)) { settled.add(child); return; }
    let map = exact;
    const unknown = map ? 0 : parent.carrierIds.length;
    // S9's current seq relation is not the relation at fork time. Core remove/import reuses
    // IDs and seq (transfer.ts:64-117); v1-migration.bun.ts:736-763 also replaces the projection.
    // V5-3's explicit-unknown path is the only warranted cold recovery for unkeyed carriers.
    const reason = unknown ? 'S9 has no source-history incarnation witness; unkeyed carrier identity is unknown' : undefined;
    if (!map) {
      map = {};
      if (unknown && source === 'event') {
        record('fork-deferred', { sessionID: child, parentID, source, unknown, reason });
        return;
      }
    }
    const deps = typeof entry === 'function' ? await entry() : entry;
    if (!activation.admitting) return;
    // A late owned event may have invalidated this entry: the handler then copies nothing, and so do we.
    const read = deps.readHistory!(child, [], { storeOnly: true });
    if (read.status !== 'available' || !deps.historyAvailable!(child)) {
      record('fork-deferred', { sessionID: child, parentID, source, reason: read.status });
      return;
    }
    await state.messageHandler.forHistory({ ...deps, onRuntimeReady: () => {} })
      .handleSessionForked({ sourceSessionID: parentID, targetSessionID: child, messageIDMap: map });
    const targetHasRows = has(readRecordedCarriers(db, child));
    const keys = read.storedSnapshot.noticeKeys;
    const applicable = parent.noticeKeys.some(key => keys.has(key)) || parent.carrierIds.some(id => Object.hasOwn(map!, id));
    // Copied nothing although something applied: the guarded copy failed. Leave it for the next boundary.
    if (targetHasRows || !applicable) settled.add(child);
    record(targetHasRows || !applicable ? 'fork-settled' : 'fork-copy-failed', { sessionID: child, parentID, source, targetHasRows,
      map: exact ? 'S11' : 'keyed-only', carriers: { proven: parent.carrierIds.filter(id => Object.hasOwn(map!, id)).length, unknown },
      ...(reason ? { reason } : {}) });
  }

  /** Native S11: awaited after the copy commits, in the child's Location. Never throws into Core. */
  async function eager(event: SessionFork, enter: (sessionID: string, carrierIDs: readonly string[]) => Promise<{ deps: HistoryDeps }>): Promise<void> {
    const rows = Array.isArray(event?.rows) ? event.rows : null;
    const valid = rows?.every(pair => Array.isArray(pair) && pair.length === 2
      && typeof pair[0] === 'string' && pair[0] && typeof pair[1] === 'string' && pair[1]);
    if (!valid || typeof event.sessionID !== 'string' || typeof event.parentID !== 'string') {
      record('fork-invalid', { sessionID: event?.sessionID, reason: 'S11 payload' });
      return;
    }
    const session = await context.session.get({ sessionID: event.sessionID });
    if (session.id !== event.sessionID || session.fork?.sessionID !== event.parentID
      || session.location.directory !== context.location.directory) {
      record('fork-invalid', { sessionID: event.sessionID, reason: 'S11 does not match Session.Info.fork' });
      return;
    }
    const parentCarriers = new Set(readRecordedCarriers(state.db!, event.parentID).carrierIds);
    const carriers = rows!.filter(([id]) => parentCarriers.has(id)).map(([, id]) => id);
    await settle(session, async () => (await enter(event.sessionID, carriers)).deps, 'S11', Object.fromEntries(rows!));
  }

  return { settle, eager, settled };
}
