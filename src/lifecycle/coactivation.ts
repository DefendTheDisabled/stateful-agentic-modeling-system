/**
 * Module 7 — Co-Activation Tracking (§3.12, §7.5.1)
 * Data collection in Phase 1. Scoring boost deferred to Phase 2.
 *
 * ⚠ Normalized pair ordering: a_entry_id < b_entry_id to avoid duplicates (§3.12)
 * ⚠ Co-activation MUST NOT affect confidence scores (§7.5.1)
 * ⚠ Co-activation TTL: 180 days (COACTIVATION_TTL_DAYS) — pruned during Tier 1 maintenance
 */

import { Database } from 'bun:sqlite';

/**
 * Related entry result from co-activation lookup.
 */
export interface RelatedEntry {
  entry_id: string;
  coactivation_count: number;
  last_coactivated_at: string;
  /** Basic metadata from state_entries — null if entry no longer exists */
  type: string | null;
  title: string | null;
  section: string | null;
}

// ─── Row types ────────────────────────────────────────────────

interface CoactivationRow {
  related_id: string;
  coactivation_count: number;
  last_coactivated_at: string;
}

interface EntryMetaRow {
  entry_id: string;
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

  const stmt = db.prepare(`
    INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
    VALUES (?, ?, 1, datetime('now'))
    ON CONFLICT(a_entry_id, b_entry_id) DO UPDATE SET
        coactivation_count = coactivation_count + 1,
        last_coactivated_at = datetime('now')
  `);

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
  // Get co-activation pairs ordered by count
  const pairs = db.query<CoactivationRow, [string, string, number]>(`
    SELECT b_entry_id AS related_id, coactivation_count, last_coactivated_at
    FROM coactivation_pairs WHERE a_entry_id = ?
    UNION ALL
    SELECT a_entry_id AS related_id, coactivation_count, last_coactivated_at
    FROM coactivation_pairs WHERE b_entry_id = ?
    ORDER BY coactivation_count DESC
    LIMIT ?
  `).all(entryId, entryId, limit);

  if (pairs.length === 0) return [];

  // Fetch entry metadata for all related entries
  const relatedIds = pairs.map(p => p.related_id);
  const placeholders = relatedIds.map(() => '?').join(',');
  const metaRows = db.query<EntryMetaRow, string[]>(
    `SELECT entry_id, type, title, section FROM state_entries WHERE entry_id IN (${placeholders})`
  ).all(...relatedIds);

  const metaMap = new Map(metaRows.map(r => [r.entry_id, r]));

  return pairs.map(p => {
    const meta = metaMap.get(p.related_id);
    return {
      entry_id: p.related_id,
      coactivation_count: p.coactivation_count,
      last_coactivated_at: p.last_coactivated_at,
      type: meta?.type ?? null,
      title: meta?.title ?? null,
      section: meta?.section ?? null,
    };
  });
}
