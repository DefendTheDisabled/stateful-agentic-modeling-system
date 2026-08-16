/**
 * Module 7 — Co-Activation Tracking (§3.12, §7.5.1)
 * Data collection in Phase 1. Scoring boost deferred to Phase 2.
 *
 * ⚠ Normalized pair ordering: a_entry_id < b_entry_id to avoid duplicates (§3.12)
 * ⚠ Co-activation MUST NOT affect confidence scores (§7.5.1)
 * ⚠ Co-activation TTL: 180 days (COACTIVATION_TTL_DAYS) — pruned during Tier 1 maintenance
 */

import { Database } from 'bun:sqlite';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/**
 * Related entry result from co-activation lookup.
 */
export interface RelatedEntry {
  entry_id: string;
  coactivation_count: number;
  last_coactivated_at: string;
  /** Basic metadata from an active state entry; inactive or missing related rows are omitted. */
  type: string | null;
  title: string | null;
  section: string | null;
}

// ─── Row types ────────────────────────────────────────────────

interface CoactivationRow {
  related_id: string;
  coactivation_count: number;
  last_coactivated_at: string;
  type: string;
  title: string | null;
  section: string | null;
}

// ─── updateCoactivation ─────────────────────────────────────

/**
 * Update co-activation pairs for entries retrieved together with positive utility (§3.12, §7.5.1).
 *
 * For each pair of entries in the provided set: INSERT or UPDATE coactivation_pairs.
 * Uses normalized pair ordering (a_entry_id < b_entry_id) to avoid duplicates.
 *
 * The SQL uses ON CONFLICT DO UPDATE per §7.5.1:
 * ```sql
 * INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
 * VALUES (min(:id1, :id2), max(:id1, :id2), 1, datetime('now'))
 * ON CONFLICT(a_entry_id, b_entry_id) DO UPDATE SET
 *     coactivation_count = coactivation_count + 1,
 *     last_coactivated_at = datetime('now');
 * ```
 */
export async function updateCoactivation(
  db: Database,
  entryIds: string[],
): Promise<void> {
  if (entryIds.length < 2) return;

  // Deduplicate entry IDs
  const uniqueIds = [...new Set(entryIds)];
  if (uniqueIds.length < 2) return;

  // Direct semantic inputs are all-or-nothing: validate every ID before any pair write.
  const placeholders = uniqueIds.map(() => '?').join(',');
  const directRows = db.query<{ entry_id: string; type: string }, string[]>(
    `SELECT entry_id, type FROM state_entries WHERE entry_id IN (${placeholders})`
  ).all(...uniqueIds);
  if (directRows.length !== uniqueIds.length || directRows.some(row => !isActiveEntryType(row.type))) {
    return;
  }

  const stmt = db.prepare(`
    INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
    VALUES (?, ?, 1, datetime('now'))
    ON CONFLICT(a_entry_id, b_entry_id) DO UPDATE SET
        coactivation_count = coactivation_count + 1,
        last_coactivated_at = datetime('now')
  `);

  db.transaction(() => {
    // Generate all pairs with normalized ordering (a < b)
    for (let i = 0; i < uniqueIds.length; i++) {
      for (let j = i + 1; j < uniqueIds.length; j++) {
        const a = uniqueIds[i];
        const b = uniqueIds[j];
        // Normalize: smaller ID first
        if (a < b) {
          stmt.run(a, b);
        } else {
          stmt.run(b, a);
        }
      }
    }
  })();
}

// ─── getRelatedEntries ──────────────────────────────────────

/**
 * Query coactivation_pairs for entries co-activated with the given entry (§3.12, §7.5.1).
 *
 * Returns ordered by coactivation_count DESC, with basic entry metadata (type, title, section).
 *
 * Uses UNION ALL per §7.5.1 to find pairs where the entry is either a or b:
 * ```sql
 * SELECT b_entry_id AS related_id, coactivation_count
 * FROM coactivation_pairs WHERE a_entry_id = :entry_id
 * UNION ALL
 * SELECT a_entry_id AS related_id, coactivation_count
 * FROM coactivation_pairs WHERE b_entry_id = :entry_id
 * ORDER BY coactivation_count DESC LIMIT 5;
 * ```
 */
export async function getRelatedEntries(
  db: Database,
  entryId: string,
  limit: number = 5,
): Promise<RelatedEntry[]> {
  const direct = db.query<{ type: string }, [string]>(
    'SELECT type FROM state_entries WHERE entry_id = ?'
  ).get(entryId);
  if (!direct || !isActiveEntryType(direct.type)) return [];

  // Filter inactive/missing related rows before LIMIT so residue cannot starve active results.
  const rows = db.query<CoactivationRow, [string, string, number]>(`
    SELECT pairs.related_id, pairs.coactivation_count, pairs.last_coactivated_at,
           se.type, se.title, se.section
    FROM (
      SELECT b_entry_id AS related_id, coactivation_count, last_coactivated_at
      FROM coactivation_pairs WHERE a_entry_id = ?
      UNION ALL
      SELECT a_entry_id AS related_id, coactivation_count, last_coactivated_at
      FROM coactivation_pairs WHERE b_entry_id = ?
    ) pairs
    JOIN state_entries se ON se.entry_id = pairs.related_id
      AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    ORDER BY pairs.coactivation_count DESC
    LIMIT ?
  `).all(entryId, entryId, limit);

  return rows
    .filter(row => isActiveEntryType(row.type))
    .map(row => ({
      entry_id: row.related_id,
      coactivation_count: row.coactivation_count,
      last_coactivated_at: row.last_coactivated_at,
      type: row.type,
      title: row.title,
      section: row.section,
    }));
}
