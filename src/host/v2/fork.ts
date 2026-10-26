/**
 * CP107 P3c (L-C22; v0.5.2 change 2 / V5-3). A fork inherits SAMS delivery records through
 * MessageHandler.handleSessionForked, which copies the parent's settled rows (copyForkRows) and,
 * under a store-only view, leaves their held/saved flags for the child's first served request to
 * reconcile. The row map comes from S11 on the eager path, or from a proven witness on recovery.
 * A fork is never delegation: Session.Info.fork is not parentID, and nothing here touches ancestry.
 */
import type { Context, SessionFork, SessionInfo } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../plugin/index.js';
import { readRecordedCarriers } from '../../injection/held-state.js';
import { hasAdoptedLifecycleAuthority, readMigrationStatus } from '../../plugin/lifecycle-authority.js';
import type { Activation } from './activation.js';
import type { HistoryDeps } from './history.js';

type Messages = NonNullable<Context['session']['messages']>;

/**
 * Core schema/identifier.ts:35-37 and session/projector.ts:187,213-216 (ede71dcb74): a fork copy's ID is
 * `${fromEvent(forkEvent)}_${seq}` and its seq IS that source seq. Core mints no other assistant ID with a
 * `_<digits>` suffix (base62 ascending IDs; assistant IDs are never caller-supplied).
 */
const COPY = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;
export function forkCopy(id: string): { base: string; seq: number } | undefined {
  const match = COPY.exec(id);
  const seq = match ? Number(match[2]) : NaN;
  return match && Number.isSafeInteger(seq) ? { base: match[1], seq } : undefined;
}

/**
 * Whether assistant `id` holds sequence `seq` in `sessionID`, from three one-row S9 reads. Core store.ts:179
 * reads `seq > afterSeq` ascending; sql.ts:94 makes (session, seq) unique; a seq never changes, a new row takes
 * a seq above every existing one, and an assistant ID never returns once deleted. Read 1 shows seq >= n with no
 * earlier assistant at or after n; read 2 that `id` is not the first after n; read 3 that `id` still existed, so
 * read 2 could not have missed it. A row deleted mid-probe is 'unknown', never a positive.
 * Assumption: no concurrent rebuild of the parent's projection resurrects deleted rows.
 */
export async function holdsSeq(messages: Messages, sessionID: string, id: string, seq: number): Promise<'yes' | 'no' | 'unknown'> {
  const first = async (after: number) => (await messages({ sessionID, order: 'asc', type: 'assistant', afterSeq: after, limit: 1 }))[0]?.id;
  if (await first(seq - 1) !== id) return 'no';
  if (await first(seq) === id) return 'no';
  return await first(seq - 1) === id ? 'yes' : 'unknown';
}

export interface CarrierWitness { map: Record<string, string>; unknown: string[]; reason?: string }

/**
 * Cold or failed-callback carrier map (V5-3). A copy's suffix only NAMES a source seq, and equal creation times
 * only choose which seq to probe; the parent seq probe is the proof. A carrier whose parent row is gone, or whose
 * probe was interrupted, stays unknown: its retrieval rows are not inherited and the child gets no change notice
 * for those entries. Stored notices need no map: SAMS identifies them by the copied stored_notice key.
 */
export async function witnessCarriers(session: Pick<Context['session'], 'messages'>, parentID: string, childID: string,
  carriers: readonly string[]): Promise<CarrierWitness> {
  if (!carriers.length) return { map: {}, unknown: [] };
  const messages: Messages | undefined = session.messages ? input => session.messages!(input) : undefined;
  if (!messages) return { map: {}, unknown: [...carriers], reason: 'S9 absent' };
  try {
    const read = (sessionID: string) => messages({ sessionID, order: 'asc', type: 'assistant' });
    const [parent, child] = await Promise.all([read(parentID), read(childID)]);
    const copies = child.flatMap(row => { const copy = forkCopy(row.id); return copy ? [{ row, ...copy }] : []; });
    if (new Set(copies.map(copy => copy.base)).size > 1) {
      return { map: {}, unknown: [...carriers], reason: 'child rows name more than one fork' };
    }
    const wanted = new Set(carriers), map: Record<string, string> = {}, unknown = new Set(carriers);
    for (const row of parent) {
      if (!wanted.has(row.id)) continue;
      let inconclusive = false;
      for (const copy of copies) {
        if (copy.row.time.created !== row.time.created) continue;
        const held = await holdsSeq(messages, parentID, row.id, copy.seq);
        if (held === 'yes') { map[row.id] = copy.row.id; break; }
        inconclusive ||= held === 'unknown';
      }
      // Present and never proven copied: it was after the boundary, unsettled at the fork, or reverted away.
      if (!inconclusive) unknown.delete(row.id);
    }
    for (const id of Object.keys(map)) unknown.delete(id);
    return { map, unknown: [...unknown] };
  } catch (error) {
    return { map: {}, unknown: [...carriers], reason: String(error) };
  }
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
   * Must complete before SAMS's first write in the child: any keyed or carrier row there makes the copy refuse.
   * `exact` is S11's map. Without it, a boundary accepts unknown carriers; the event waits for a complete witness.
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
    const deps = typeof entry === 'function' ? await entry() : entry;
    if (!activation.admitting) return;
    let map = exact, witness: CarrierWitness | undefined;
    if (!map) {
      witness = await witnessCarriers(context.session, parentID, child, parent.carrierIds);
      map = witness.map;
      if (witness.unknown.length && source === 'event') {
        record('fork-deferred', { sessionID: child, parentID, source, unknown: witness.unknown.length, reason: witness.reason });
        return;
      }
    }
    // A late owned event may have invalidated this entry: the handler then copies nothing, and so do we.
    const read = deps.readHistory!(child, [], { storeOnly: true });
    if (read.status !== 'available' || !deps.historyAvailable!(child)) {
      record('fork-deferred', { sessionID: child, parentID, source, reason: read.status });
      return;
    }
    await state.messageHandler.forHistory({ ...deps, onRuntimeReady: () => {} })
      .handleSessionForked({ sourceSessionID: parentID, targetSessionID: child, messageIDMap: map });
    const copied = has(readRecordedCarriers(db, child));
    const keys = read.storedSnapshot.noticeKeys;
    const applicable = parent.noticeKeys.some(key => keys.has(key)) || parent.carrierIds.some(id => Object.hasOwn(map!, id));
    // Copied nothing although something applied: the guarded copy failed. Leave it for the next boundary.
    if (copied || !applicable) settled.add(child);
    record(copied || !applicable ? 'fork-settled' : 'fork-copy-failed', { sessionID: child, parentID, source, copied,
      map: exact ? 'S11' : 'witness', carriers: { proven: Object.keys(map).length, unknown: witness?.unknown.length ?? 0 },
      ...(witness?.reason ? { reason: witness.reason } : {}) });
  }

  /** Native S11: awaited after the copy commits, in the child's Location. Never throws into Core. */
  async function eager(event: SessionFork, enter: (sessionID: string) => Promise<{ deps: HistoryDeps }>): Promise<void> {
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
    await settle(session, async () => (await enter(event.sessionID)).deps, 'S11', Object.fromEntries(rows!));
  }

  return { settle, eager, settled };
}
