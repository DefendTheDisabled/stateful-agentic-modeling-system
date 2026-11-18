/**
 * CP-stm-119 C1: the Maintenance notice. Lists the upkeep in a project that no request is likely to reach — open
 * to-dos unchanged for 30 days or more, and standing limits missing CP-stm-118's reach tag or scoped without triggers —
 * when a state-manager session's instructions are composed (C2), and in `sams_status` `curation.maintenance` (C3).
 * Read-only; no schema, record or claim. State-manager decides what to do with each item (state-manager.md, Maintenance).
 * Author: Partner-Opus 2026-11-01T20:05-06:00 (ses_e6606cc3bffe4R24XdBP5nMGjR)
 */
import type { Database } from 'bun:sqlite';
import type { MaintenanceCurationReport, MaintenanceKindReport } from '../types.js';
import { ownProjectForms } from '../core/citations.js';
import { displayEntryId } from '../injection/formatting.js';
import { isCurrentStartRow, limitReach, limitReachTag, triggerPhrases, type SnapshotRow } from '../injection/snapshot-data.js';
import { sessionHash } from '../repair/queue.js';

/** A to-do is listed once its `modified_at` is at least this many days old. */
export const MAINT_TODO_DAYS = 30;
/** At most this many IDs of each kind are listed; every eligible item is counted. */
export const MAINT_LIST_MAX = 10;
const DAY_MS = 86_400_000;

/** Every eligible item of one kind: the count and the full ID list in stable order (oldest `modified_at`, then row id). */
export interface MaintenanceKind { count: number; ids: string[] }
export interface MaintenanceItems { todos: MaintenanceKind; limits: MaintenanceKind }

/** A stored SQLite timestamp read as UTC (`YYYY-MM-DD HH:MM:SS`, or ISO with or without a zone); NaN when unreadable. */
export function utcMs(value: string | null | undefined): number {
  if (!value) return NaN;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : `${iso}Z`);
}

type Row = Pick<SnapshotRow, 'invalid_at' | 'injection_priority' | 'epistemic_status'> & { id: number; entry_id: string; modified_at: string | null };

/** Oldest first; an unreadable time sorts last; ties by row id. */
function stable(rows: Row[]): string[] {
  const at = (row: Row) => { const ms = utcMs(row.modified_at); return Number.isFinite(ms) ? ms : Infinity; };
  return rows.sort((a, b) => (at(a) - at(b)) || a.id - b.id).map(row => row.entry_id);
}

function all<T>(db: Database, sql: string): T[] {
  const statement = db.prepare<T, []>(sql);
  try { return statement.all(); } finally { statement.finalize(); }
}

/** (a) Current `todo` entries at `SEARCH_AVAILABLE` whose `modified_at` is 30 or more days before `now` (UTC). */
export function waitingTodos(db: Database, now: number = Date.now()): MaintenanceKind {
  const cutoff = now - MAINT_TODO_DAYS * DAY_MS;
  const rows = all<Row>(db, `SELECT id, entry_id, modified_at, invalid_at, injection_priority, epistemic_status FROM state_entries
    WHERE type = 'todo' AND injection_priority = 'SEARCH_AVAILABLE' AND invalid_at IS NULL`)
    .filter(row => isCurrentStartRow(row) && utcMs(row.modified_at) <= cutoff);
  const ids = stable(rows);
  return { count: ids.length, ids };
}

/**
 * (b) Current standing limits that CP-stm-118's curation checks count: no single reach tag (`untagged_limits`), or
 * tagged scoped with no trigger phrase (`scoped_without_triggers`). Same rows and predicates as `getMaintenanceCandidates`.
 */
export function waitingLimits(db: Database): MaintenanceKind {
  const rows = all<Row & Pick<SnapshotRow, 'tags' | 'triggers'>>(db, `SELECT id, entry_id, modified_at, tags, triggers, invalid_at,
    injection_priority, epistemic_status FROM state_entries WHERE type = 'constraint' AND section = 'standing-decisions'`)
    .filter(isCurrentStartRow)
    .filter(row => limitReachTag(row.tags) === null || (limitReach(row.tags) === 'scoped' && triggerPhrases(row.triggers).length === 0));
  const ids = stable(rows);
  return { count: ids.length, ids };
}

/** Both kinds, each the full eligible list in stable order (not a capped prefix). Throws when either read fails. */
export function waitingItems(db: Database, now: number = Date.now()): MaintenanceItems {
  return { todos: waitingTodos(db, now), limits: waitingLimits(db) };
}

/**
 * Up to `max` IDs taken circularly from `hash(sessionId) mod n` over the whole list, so items beyond the first `max`
 * are listed in some sessions and sessions working at once tend to start on different items. Collisions are possible
 * (always, with one item). Without a session ID the listing starts at the first item.
 */
export function rotateIds(ids: readonly string[], sessionId: string | undefined, max: number = MAINT_LIST_MAX): string[] {
  const n = ids.length;
  if (!n) return [];
  const offset = sessionId ? sessionHash(sessionId) % n : 0;
  return Array.from({ length: Math.min(max, n) }, (_, i) => ids[(offset + i) % n]);
}

/** The notice, or null when nothing is listed. `project` is the display name IDs are shown with. */
export function formatMaintenanceNotice(project: string, items: MaintenanceItems, sessionId: string | undefined): string | null {
  const line = (label: string, kind: MaintenanceKind) => kind.count
    ? [`- ${label}: ${kind.count} (${rotateIds(kind.ids, sessionId).map(id => displayEntryId(id, project)).join(', ')})`] : [];
  const lines = [
    ...line(`open to-dos unchanged for ${MAINT_TODO_DAYS} days or more`, items.todos),
    ...line('standing limits without a reach tag, or scoped without triggers', items.limits),
  ];
  if (!lines.length) return null;
  return ['## Maintenance', '', 'Upkeep in this project that no request is likely to reach:', ...lines,
    "After your request, handle what it can carry, as your instructions' Maintenance section describes."].join('\n');
}

/** The notice for a state-manager session in this project, read now. */
export function maintenanceNoticeFor(db: Database, sessionId: string | undefined, now: number = Date.now()): string | null {
  return formatMaintenanceNotice(ownProjectForms(db).name, waitingItems(db, now), sessionId);
}

/**
 * C3: `sams_status` `curation.maintenance`. Counts are uncapped; `ids` are the first ten in stable order, in display form.
 * `notice` is the resolved `maintenance_notice` switch where known (the own project) and 'unknown' otherwise. A kind
 * whose read fails reports `{ error }`; the other kind and the other curation classes still report.
 */
export function maintenanceStatus(db: Database, notice: boolean | 'unknown', now: number = Date.now()): MaintenanceCurationReport {
  let name = '';
  try { name = ownProjectForms(db).name; } catch { /* IDs stay as stored */ }
  const shown = (read: () => MaintenanceKind): MaintenanceKindReport => {
    try {
      const kind = read();
      return { count: kind.count, ids: kind.ids.slice(0, MAINT_LIST_MAX).map(id => displayEntryId(id, name)) };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  };
  return { todos: shown(() => waitingTodos(db, now)), limits: shown(() => waitingLimits(db)), notice };
}
