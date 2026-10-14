/** CP-stm-085 A1: selection-local, read-only creation/content/status event dates. */
import type { Database } from 'bun:sqlite';
import { toSqliteUtcBound } from '../utils/date-bounds.js';

const DAY_MS = 86_400_000;

/** SQLite's timestamps without an offset are UTC, never the machine's local zone. */
export function eventTimeMs(value: string | null | undefined): number | null {
  if (!value) return null;
  try {
    const normalized = toSqliteUtcBound(value, 'lower', 'event time');
    // Filter bounds deliberately discard fractions for SQLite text comparisons. Event
    // instants must keep them: a later event in the same second is still after selection.
    // Reuse its strict calendar/offset validation, then restore the validated fraction.
    const fraction = /\.(\d+)/.exec(value)?.[1];
    const ms = Date.parse(normalized.replace(' ', 'T') + 'Z')
      + (fraction === undefined ? 0 : Number(`0.${fraction}`) * 1000);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

export function eventAgeDays(eventAt: string | null, selectedAt: string): number | undefined {
  const event = eventTimeMs(eventAt);
  const selected = eventTimeMs(selectedAt);
  if (event === null || selected === null || event > selected) return undefined;
  return Math.floor(selected / DAY_MS) - Math.floor(event / DAY_MS);
}

/**
 * Cache misses are projected together. A3 needs pin ages before its actual listed-section
 * charge; the second disjoint batch adds finally selected scored/index IDs. No ID's history
 * is read twice, and formatting never reads the DB. The history join uses idx_history_entry_seq.
 */
export function projectEntryEventDates(
  db: Database,
  entryIds: Iterable<string>,
  selectedAt: string,
  cache: Map<string, string | null>,
): void {
  const ids = [...new Set(entryIds)].filter(id => !cache.has(id));
  if (ids.length === 0) return;
  const selectedMs = eventTimeMs(selectedAt);
  if (selectedMs === null) throw new Error('Invalid selection instant for entry event projection');
  // No raw history bodies are loaded. Validate timestamps individually: a text MAX would
  // mix ISO offsets with SQLite UTC, and an invalid latest time must not hide an older one.
  const rows = db.query<{
    entry_id: string; created_at: string; event_times: string;
  }, string[]>(`
    SELECT se.entry_id, se.created_at,
           json_group_array(sh.created_at)
             FILTER (WHERE sh.field_changed IN ('content', 'epistemic_status')) AS event_times
    FROM state_entries se
    LEFT JOIN state_history sh ON sh.state_entry_id = se.id
    WHERE se.entry_id IN (${ids.map(() => '?').join(',')})
    GROUP BY se.id
  `).all(...ids);
  for (const id of ids) cache.set(id, null);
  for (const row of rows) {
    const created = eventTimeMs(row.created_at);
    let latest = created !== null && created <= selectedMs ? created : null;
    for (const time of JSON.parse(row.event_times) as string[]) {
      const changed = eventTimeMs(time);
      if (changed !== null && changed <= selectedMs) {
        latest = latest === null ? changed : Math.max(latest, changed);
      }
    }
    // Date clips toward zero; floor first to retain a pre-epoch event's UTC day.
    cache.set(row.entry_id, latest === null ? null : new Date(Math.floor(latest)).toISOString());
  }
}
