/** CP-stm-085 B4: local evidence, ordinal head fusion and expiring curated reserve. */
import type { Database } from 'bun:sqlite';
import type { IndexLease, StartIndexEntry, StartIndexHead } from '../types.js';
import { eventTimeMs } from '../core/entry-events.js';
import { cosineSimilarity } from '../utils/math.js';
import { resolveEntryIds } from '../read/tools.js';
import { formatStartIndexLine, formatStartIndexSection, startIndexOverhead } from './formatting.js';
import { navigation, newestCreated, isoInstant, subsequentActiveDays, type RatingEvidence,
  type SnapshotData, type SnapshotRow } from './snapshot-data.js';

// Provisional nomic-v1.5/768 embedQuery search_query:/mean-normalized pilot calibration
// (default-auto; measured webgpu/fp16). Different model/device/dtype/prefix/normalization
// needs remeasurement; this is not a universal per-entry relevance threshold.
export const START_INDEX_MATCH_GATE = 0.65;
export const START_INDEX_HEAD_SIZE = 150;
export const START_INDEX_RRF_K = 60;

type ActiveDays = Array<{ day: number; firstStart: number }>;

function vector(value: unknown): Float32Array | null {
  let result: Float32Array;
  if (value instanceof Float32Array) result = value.slice();
  else if (value instanceof Uint8Array && value.byteLength > 0 && value.byteLength % 4 === 0) {
    // Bun/Buffer views can have surrounding bytes and nonzero offsets. Copy only the view.
    result = new Float32Array(Uint8Array.from(value).buffer);
  } else return null;
  if (!result.length || !result.every(Number.isFinite)) return null;
  let norm = 0;
  for (const part of result) norm += part * part;
  return Number.isFinite(norm) && norm > 0 ? result : null;
}

export function validQueryVector(value: unknown): Float32Array | null { return vector(value); }

function cosine(a: Float32Array, b: Float32Array): number | null {
  if (a.length !== b.length) return null;
  const value = cosineSimilarity(a, b);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : null;
}

export function evaluateIndexLease(tags: string | null, ratings: RatingEvidence[], days: ActiveDays, at: number): IndexLease {
  let parsed: unknown;
  try { parsed = JSON.parse(tags ?? '[]'); } catch { parsed = []; }
  let tag: number | null = null;
  if (Array.isArray(parsed)) for (const value of parsed) {
    if (typeof value !== 'string') continue;
    const match = /^startindex-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/.exec(value);
    if (!match) continue;
    const time = eventTimeMs(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00Z`);
    if (time !== null && time <= at) tag = Math.max(tag ?? time, time);
  }
  if (tag === null) return { state: 'unendorsed', tag_at: null, renewed_at: null };
  let renewed = tag;
  const own = ratings.filter(rating => rating.at >= tag! && rating.at <= at)
    .sort((a, b) => a.at - b.at || a.score - b.score);
  let state: IndexLease['state'] = 'active';
  for (let i = 0; i < own.length;) {
    const instant = own[i].at;
    const group: RatingEvidence[] = [];
    while (i < own.length && own[i].at === instant) group.push(own[i++]);
    if (subsequentActiveDays(days, renewed, instant) >= 7) { state = 'lapsed'; break; }
    if (group.some(rating => rating.score < 0.1)) { state = 'ended'; break; }
    if (group.some(rating => rating.score >= 0.4)) renewed = instant;
  }
  if (state === 'active' && subsequentActiveDays(days, renewed, at) >= 7) state = 'lapsed';
  return { state, tag_at: isoInstant(tag), renewed_at: isoInstant(renewed) };
}

export interface StartIndexEvidence {
  queryEvaluated: boolean;
  cosines: Map<number, number>;
  cited: Map<string, number>;
  ratings: Map<number, RatingEvidence[]>;
  days: ActiveDays;
}

/**
 * `restated` (CP-stm-088 A1): per owner, the display addresses whose binding content that owner restates
 * (a standing decision's checked source citations); those addresses add no cited vote from that owner.
 */
export function readStartIndexEvidence(
  db: Database, data: SnapshotData, universe: SnapshotRow[], owners: SnapshotRow[], project: string,
  query: Float32Array | null, ratings: Map<number, RatingEvidence[]>, days: ActiveDays,
  restated: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): StartIndexEvidence {
  const cosines = new Map<number, number>();
  if (query) {
    try {
      const lookup = db.prepare<{ content_embedding: unknown }, [number]>(
        'SELECT content_embedding FROM vec_state_entries WHERE rowid = ?',
      );
      for (const row of universe) {
        try {
          const stored = vector(lookup.get(row.id)?.content_embedding);
          const value = stored ? cosine(query, stored) : null;
          if (value !== null) cosines.set(row.id, value);
        } catch { /* A missing/bad row vector affects matching only. */ }
      }
    } catch { /* An unavailable vec0 table disables matching, not the start. */ }
  }
  const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}:([1-9][0-9]*)(?![A-Za-z0-9_])`, 'g');
  const byOwner = owners.map(owner => new Set([...owner.content.matchAll(pattern)].map(match => `${project}:${match[1]}`)
    .filter(address => !restated.get(owner.entry_id)?.has(address))));
  const addresses = [...new Set(byOwner.flatMap(ids => [...ids]))];
  const resolved = resolveEntryIds(db, addresses);
  const aliases = new Map(addresses.map((address, i) => [address, resolved[i]]));
  const allowed = new Set(universe.map(row => row.entry_id));
  const cited = new Map<string, number>();
  for (const ids of byOwner) {
    const stored = new Set([...ids].flatMap(id => {
      const resolution = aliases.get(id)!;
      return 'stored_id' in resolution && allowed.has(resolution.stored_id) ? [resolution.stored_id] : [];
    }));
    for (const id of stored) cited.set(id, (cited.get(id) ?? 0) + 1);
  }
  return { queryEvaluated: query !== null, cosines, cited, ratings, days };
}

export function rankStartIndex(pool: SnapshotRow[], data: SnapshotData, evidence: StartIndexEvidence): {
  entries: StartIndexEntry[]; matchEnabled: boolean;
} {
  const ties = (a: SnapshotRow, b: SnapshotRow) => b.foundational - a.foundational || newestCreated(a, b);
  const latest = (row: SnapshotRow) => data.evidence.get(row.id)?.latest ?? -Infinity;
  const useful = new Map<number, number>();
  for (const row of pool) {
    for (const rating of evidence.ratings.get(row.id) ?? []) {
      if (rating.score >= 0.4 && subsequentActiveDays(evidence.days, rating.at, data.selectedMs) < 30) {
        useful.set(row.id, Math.max(useful.get(row.id) ?? rating.at, rating.at));
      }
    }
  }
  const matchEnabled = pool.some(row => (evidence.cosines.get(row.id) ?? -Infinity) >= START_INDEX_MATCH_GATE);
  const lists: Array<[StartIndexHead, SnapshotRow[], boolean]> = [
    ['match', matchEnabled ? pool.filter(row => evidence.cosines.has(row.id)).sort((a, b) =>
      evidence.cosines.get(b.id)! - evidence.cosines.get(a.id)! || ties(a, b)) : [], true],
    ['cited', pool.filter(row => evidence.cited.has(row.entry_id)).sort((a, b) =>
      evidence.cited.get(b.entry_id)! - evidence.cited.get(a.entry_id)! || latest(b) - latest(a) || ties(a, b)), false],
    ['revised', pool.filter(row => Number.isFinite(latest(row))).sort((a, b) => latest(b) - latest(a) || ties(a, b)), true],
    ['rated useful', pool.filter(row => useful.has(row.id)).sort((a, b) => useful.get(b.id)! - useful.get(a.id)! || ties(a, b)), true],
  ];
  const candidates = new Map<number, StartIndexEntry>();
  for (const [head, ranked, capped] of lists) {
    for (const [i, row] of (capped ? ranked.slice(0, START_INDEX_HEAD_SIZE) : ranked).entries()) {
      let item = candidates.get(row.id);
      if (!item) {
        const revision = data.evidence.get(row.id)?.latest ?? null;
        item = { ...navigation(row, data), heads: {}, fused_score: 0,
          revision_at: revision === null ? null : isoInstant(revision),
          rated_useful_at: useful.has(row.id) ? isoInstant(useful.get(row.id)!) : null,
          lease: evaluateIndexLease(row.tags, evidence.ratings.get(row.id) ?? [], evidence.days, data.selectedMs),
          reserved: false };
        candidates.set(row.id, item);
      }
      item.heads[head] = i + 1;
      item.fused_score += 1 / (START_INDEX_RRF_K + i + 1);
    }
  }
  const rowById = new Map(pool.map(row => [row.entry_id, row]));
  return { matchEnabled, entries: [...candidates.values()].sort((a, b) =>
    b.fused_score - a.fused_score || ties(rowById.get(a.entry_id)!, rowById.get(b.entry_id)!)) };
}

export interface FittedStartIndex {
  entries: StartIndexEntry[];
  state: 'rendered' | 'disabled' | 'below_floor' | 'empty';
  omitted: number; activeCurated: number; reserved: number; unserved: number;
}

export function fitStartIndex(ranked: StartIndexEntry[], poolCount: number, budget: number, project: string, at: string): FittedStartIndex {
  const curated = ranked.filter(entry => entry.lease.state === 'active');
  const result = (entries: StartIndexEntry[], reserved: number, state: FittedStartIndex['state']): FittedStartIndex => ({
    entries, reserved, state, omitted: poolCount - entries.length,
    activeCurated: curated.length, unserved: curated.length - reserved,
  });
  if (budget === 0) return result([], 0, 'disabled');
  if (!ranked.length) return result([], 0, 'empty');
  // Principal's fixed pool-size reservation (CP6b84593): neither the capacity nor
  // the curated half depends on the actual omission count. No width iteration/scan.
  const capacity = Math.max(0, budget * 4 - startIndexOverhead(poolCount));
  const entries: StartIndexEntry[] = [];
  const served = new Set<string>();
  let used = 0; let reserveUsed = 0;
  for (const entry of curated) {
    const item = { ...entry, reserved: true };
    const cost = formatStartIndexLine(item, project, at).length + 1;
    if (reserveUsed + cost > capacity / 2) break;
    entries.push(item); served.add(item.entry_id); used += cost; reserveUsed += cost;
  }
  const reserved = entries.length;
  for (const entry of ranked) {
    if (served.has(entry.entry_id)) continue;
    const item = { ...entry, reserved: false };
    const cost = formatStartIndexLine(item, project, at).length + 1;
    if (used + cost > capacity) break;
    entries.push(item); used += cost;
  }
  if (!entries.length) return result([], 0, 'below_floor');
  if (formatStartIndexSection(entries, poolCount - entries.length, project, at).length > budget * 4) {
    throw new Error('Start index exceeded its firm rendered allowance');
  }
  return result(entries, reserved, 'rendered');
}
