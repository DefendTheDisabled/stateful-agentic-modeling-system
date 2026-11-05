/** CP-stm-085 B4: local evidence, ordinal head fusion and expiring curated reserve. */
import type { Database } from 'bun:sqlite';
import type { IndexLease, StartIndexEntry, StartIndexHead, MeaningSkipped } from '../types.js';
import { getEligibleVectors, type VectorSpace } from '../embedding/vector-space.js';
import { consumerReadTable, readerCalibration, type RequestSpace } from '../embedding/space-readers.js';
import { withSearchReadSnapshot } from '../read/search-experiment.js';
import { searchMeaningVerdict } from '../core/search-scope.js';
import { eventTimeMs } from '../core/entry-events.js';
import { cosineSimilarity } from '../utils/math.js';
import { resolveEntryIds } from '../read/tools.js';
import { ownCitationPattern } from '../core/citations.js';
import { findReplacement, findReplacements } from '../core/replacement.js';
import { formatStartIndexLine, formatStartIndexSection, startIndexOverhead, formatListedEntry, displayEntryId,
  TASK_HEADING, TASK_WHERE, TASK_NOT_FOUND, TASK_UNCHECKED, TASK_NO_SUCCESSOR, TASK_NOT_ESTABLISHED, taskMoreLine,
  TASK_HOP_HEADING, taskHopLine } from './formatting.js';
import { navigation, newestCreated, isoInstant, subsequentActiveDays, isCurrentStartRow, type RatingEvidence,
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
  const own = ratings.filter(rating => !rating.carried && rating.at >= tag! && rating.at <= at)
    .sort((a, b) => a.at - b.at || a.score - b.score);
  let state: IndexLease['state'] = 'active';
  for (let i = 0; i < own.length;) {
    const instant = own[i].at;
    const group: RatingEvidence[] = [];
    while (i < own.length && own[i].at === instant) group.push(own[i++]);
    if (subsequentActiveDays(days, renewed, instant) >= 7) { state = 'lapsed'; break; }
    if (group.some(rating => rating.score >= 0.4)) renewed = instant;
  }
  if (state === 'active' && subsequentActiveDays(days, renewed, at) >= 7) state = 'lapsed';
  return { state, tag_at: isoInstant(tag), renewed_at: isoInstant(renewed) };
}

export interface StartIndexEvidence {
  meaning_skipped?: MeaningSkipped;
  meaningCoverage?: { covered: number; total: number };
  queryEvaluated: boolean;
  cosines: Map<number, number>;
  cited: Map<string, number>;
  ratings: Map<number, RatingEvidence[]>;
  days: ActiveDays;
  /** CP-stm-108 B2: the match head's gate in a non-nomic active space; absent, START_INDEX_MATCH_GATE. */
  matchGate?: number;
}

export function readStartIndexEvidence(
  db: Database, data: SnapshotData, universe: SnapshotRow[], owners: SnapshotRow[], project: string,
  query: Float32Array | null, ratings: Map<number, RatingEvidence[]>, days: ActiveDays,
  querySpace?: VectorSpace | null,
  /** CP-stm-108 B2: the state consumer's active space when it is not nomic; absent, today's table and gate. */
  space?: Exclude<RequestSpace, 'nomic'>,
): StartIndexEvidence {
  const cosines = new Map<number, number>();
  let meaningSkipped: MeaningSkipped | undefined;
  let meaningCoverage: StartIndexEvidence['meaningCoverage'];
  let queryEvaluated = query !== null;
  const matchGate = space ? readerCalibration(space)?.startMatch.value : undefined;
  if (query) {
    try {
      withSearchReadSnapshot(db, () => {
        // The active family's lead vectors, resolved inside this snapshot (identifiers from a compiled family set).
        const table = space ? consumerReadTable(db, 'state', space)?.table : 'vec_state_entries';
        if (!table) { meaningSkipped = { reason: 'space_not_kept', scope: 'entries' }; queryEvaluated = false; return; }
        const verdict = searchMeaningVerdict(db, table, querySpace ?? null, query.length);
        meaningSkipped = verdict.meaning_skipped;
        queryEvaluated = verdict.usable;
        if (!verdict.usable) return;
        // Eligibility is resolved once in THIS snapshot, not re-read for every entry and never cached across starts.
        // The ranking universe excludes held entries, Session Performance and hidden profiles.
        const vectors = getEligibleVectors(db, table, universe.map(row => row.id), querySpace);
        let covered = 0;
        for (const row of universe) {
          try {
            const stored = vector(vectors.get(row.id));
            const value = stored ? cosine(query, stored) : null;
            if (value !== null) { covered++; cosines.set(row.id, value); }
          } catch { /* A missing/bad row vector affects matching only. */ }
        }
        meaningCoverage = { covered, total: universe.length };
      });
    } catch {
      queryEvaluated = false;
      meaningCoverage = undefined;
      meaningSkipped = { reason: 'checking', scope: 'entries' };
    }
  }
  // CP-stm-100 C-B5 (state-model:1517): the lane's name-only form, matched case-insensitively; the address is built
  // from the configured name, so `State-model:42` and `state-model:42` count as the same citation.
  const pattern = ownCitationPattern(project);
  const byOwner = owners.map(owner => new Set([...owner.content.matchAll(pattern)].map(match => `${project}:${match[1]}`)));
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
  return { queryEvaluated, cosines, cited, ratings, days, ...(meaningSkipped ? { meaning_skipped: meaningSkipped } : {}),
    ...(meaningCoverage ? { meaningCoverage } : {}), ...(matchGate !== undefined ? { matchGate } : {}) };
}

export function rankStartIndex(pool: SnapshotRow[], data: SnapshotData, evidence: StartIndexEvidence): {
  entries: StartIndexEntry[]; matchEnabled: boolean;
} {
  const ties = (a: SnapshotRow, b: SnapshotRow) => b.foundational - a.foundational || newestCreated(a, b);
  const latest = (row: SnapshotRow) => data.evidence.get(row.id)?.latest ?? -Infinity;
  const useful = new Map<number, number>();
  const usefulCarried = new Map<number, boolean>();
  for (const row of pool) {
    for (const rating of evidence.ratings.get(row.id) ?? []) {
      if (rating.score >= 0.4 && subsequentActiveDays(evidence.days, rating.at, data.selectedMs) < 30) {
        const previous = useful.get(row.id);
        // CP-stm-102 C-4: the deciding rating is the latest qualifying one; an own rating at the same instant wins.
        if (previous === undefined || rating.at > previous) { useful.set(row.id, rating.at); usefulCarried.set(row.id, !!rating.carried); }
        else if (rating.at === previous && !rating.carried) usefulCarried.set(row.id, false);
      }
    }
  }
  const gate = evidence.matchGate ?? START_INDEX_MATCH_GATE; // CP-stm-108: the active space's record (8B 0.503)
  const matchEnabled = pool.some(row => (evidence.cosines.get(row.id) ?? -Infinity) >= gate);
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
          ...(usefulCarried.get(row.id) ? { rated_useful_carried: true } : {}),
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

/** The incumbent figure: the firm allotment less the heading, legend and widest omission line (start-index.ts:173). */
export function startIndexCapacity(poolCount: number, budget: number): number {
  return Math.max(0, budget * 4 - startIndexOverhead(poolCount));
}

/** The curated prefix: active leases in fused order while their lines fit in half the capacity (CP-085 B4). */
export function curatedPrefix(ranked: StartIndexEntry[], capacity: number, project: string, at: string): { entries: StartIndexEntry[]; used: number } {
  const entries: StartIndexEntry[] = [];
  let used = 0;
  for (const entry of ranked.filter(item => item.lease.state === 'active')) {
    const item = { ...entry, reserved: true };
    const cost = formatStartIndexLine(item, project, at).length + 1;
    if (used + cost > capacity / 2) break;
    entries.push(item); used += cost;
  }
  return { entries, used };
}

/**
 * CP-stm-100 §4.2: `taken` is the task block's charge against the same allotment: `chars` count against the capacity
 * left after the curated prefix, and `ids` (the block's rendered pool entries) are not listed again. Without `taken`
 * this is the incumbent function.
 */
export function fitStartIndex(ranked: StartIndexEntry[], poolCount: number, budget: number, project: string, at: string,
  taken?: { chars: number; ids: ReadonlySet<string> }): FittedStartIndex {
  const curated = ranked.filter(entry => entry.lease.state === 'active');
  const skipped = taken?.ids.size ?? 0;
  const result = (entries: StartIndexEntry[], reserved: number, state: FittedStartIndex['state']): FittedStartIndex => ({
    entries, reserved, state, omitted: poolCount - entries.length - skipped,
    activeCurated: curated.length, unserved: curated.length - reserved,
  });
  if (budget === 0) return result([], 0, 'disabled');
  if (!ranked.length) return result([], 0, 'empty');
  // Principal's fixed pool-size reservation (CP6b84593): neither the capacity nor
  // the curated half depends on the actual omission count. No width iteration/scan.
  const capacity = startIndexCapacity(poolCount, budget);
  const prefix = curatedPrefix(ranked, capacity, project, at);
  const entries: StartIndexEntry[] = [...prefix.entries];
  const served = new Set<string>(entries.map(entry => entry.entry_id));
  const blockChars = taken?.chars ?? 0;
  let used = prefix.used;
  const reserved = entries.length;
  for (const entry of ranked) {
    if (served.has(entry.entry_id) || taken?.ids.has(entry.entry_id)) continue;
    const item = { ...entry, reserved: false };
    const cost = formatStartIndexLine(item, project, at).length + 1;
    if (used + blockChars + cost > capacity) break;
    entries.push(item); used += cost;
  }
  if (!entries.length) return result([], 0, 'below_floor');
  if (blockChars + formatStartIndexSection(entries, poolCount - entries.length - skipped, project, at).length > budget * 4) {
    throw new Error('Start index exceeded its firm rendered allowance');
  }
  return result(entries, reserved, 'rendered');
}

// ─── CP-stm-100 Part B: the named-entry task block ─────────────────────────────────────────────────────────────────

export const TASK_NAMED_CAP = 40;
export const TASK_NAMED_FULL_SHARE = 0.4;
export const TASK_BLOCK_SHARE = 0.5;

export interface TaskBlockInput {
  db: Database; data: SnapshotData; project: string; uuid: string | null; opening: string | undefined;
  budget: number; capacity: number; poolIds: ReadonlySet<string>;
  /** Where entries already show in this start: held in full, as summary lines, in Recent changes, in the curated prefix. */
  heldFull: ReadonlySet<string>; summaryShown: ReadonlySet<string>; recentShown: ReadonlySet<string>; curated: ReadonlySet<string>;
}

export interface TaskBlock {
  state: 'none' | 'disabled' | 'no_room' | 'empty' | 'rendered';
  lines: string[];
  /** Characters charged to the allotment: heading and every line with its newline (report 77 §3.2). */
  chars: number;
  /** Entries whose substantive line the block renders, in order; their pool part is not listed in the index. */
  rendered: string[];
  named: number;
  /**
   * CP-stm-117 C1: the current endpoint (`isCurrentStartRow`) of each of the first TASK_NAMED_CAP named addresses, in
   * opening order and once each, wherever it shows — full, compact or omitted lines included. A superseded or merged
   * address gives its current successor; a missing, unchecked, retired-without-current, ruled-out or record entry gives
   * none. Empty when the block is disabled, has no room or its resolution failed.
   */
  endpoints: string[];
  /** CP-stm-117 C1: how many cited-entry lines the block ends with (absent: none). */
  hop?: number;
}

/**
 * The own-project IDs the opening names in canonical form, first 40 distinct by order of first mention, each with its
 * currency and where it shows; full lines while the block is within 0.40 of the capacity, then compact lines, then one
 * count line whose room is reserved; the whole block within half the capacity. No match head (S-4 declined).
 */
/** CP-stm-100's parse of the opening: distinct own-project entry numbers, in order of first mention (shared with CP-stm-118). */
export function namedOpeningNumbers(opening: string | undefined, project: string, uuid: string | null): string[] {
  return [...new Set([...(opening ?? '').matchAll(ownCitationPattern(project, uuid))].map(match => match[1]))];
}

/**
 * CP-stm-118 §2.2: the stored IDs of the entries the opening names, as the task block resolves them (its first
 * TASK_NAMED_CAP numbers), each with its current successor when it has been superseded or merged (session 4's review,
 * ISC 14108: an opening that cites an old limit ID promotes the limit now in force). Empty when resolution fails; a
 * failed successor lookup leaves that entry alone.
 */
export function namedOpeningEntries(db: Database, data: SnapshotData, opening: string | undefined, project: string,
  uuid: string | null): Set<string> {
  const numbers = namedOpeningNumbers(opening, project, uuid).slice(0, TASK_NAMED_CAP);
  const named = new Set<string>();
  if (!numbers.length) return named;
  let resolved: ReturnType<typeof resolveEntryIds>;
  try { resolved = resolveEntryIds(db, numbers.map(n => uuid ? `${uuid}:${n}` : `${project}:${n}`)); } catch { return named; }
  for (const address of resolved) {
    if (!('stored_id' in address)) continue;
    named.add(address.stored_id);
    const row = data.byId.get(address.stored_id);
    if (!row || row.invalid_at === null) continue;
    try {
      const route = data.evidence.get(row.id)!.replacement ??= findReplacement(db, row.id);
      if (route.current) named.add(route.current);
    } catch { /* the named entry stays; its successor is not promoted */ }
  }
  return named;
}

export function selectTaskBlock(input: TaskBlockInput): TaskBlock {
  const { db, data, project, uuid } = input;
  const numbers = namedOpeningNumbers(input.opening, project, uuid);
  const none = (state: TaskBlock['state']): TaskBlock => ({ state, lines: [], chars: 0, rendered: [], named: numbers.length, endpoints: [] });
  if (!numbers.length) return none('none');
  if (input.budget === 0) return none('disabled');
  const lineCost = (line: string) => line.length + 1;
  const heading = `\n\n## ${TASK_HEADING}\n`.length;
  const moreReserve = lineCost(taskMoreLine(numbers.length));
  const cap = Math.floor(input.capacity * TASK_BLOCK_SHARE);
  if (cap < heading + moreReserve) return none('no_room');
  let resolved: Array<ReturnType<typeof resolveEntryIds>[number]> | null = null;
  // Only the first TASK_NAMED_CAP can have a line; the rest are counted.
  try { resolved = resolveEntryIds(db, numbers.slice(0, TASK_NAMED_CAP).map(n => uuid ? `${uuid}:${n}` : `${project}:${n}`)); } catch { resolved = null; }
  // The entry's size is auxiliary: a failed size read (preparing or executing) leaves the size out, as for an entry with
  // no recorded size; the line's currency and location come from the snapshot and stay as they are.
  let sizeQuery: ReturnType<typeof db.query<{ estimated_tokens: number | null }, [string]>> | null = null;
  try { sizeQuery = db.query<{ estimated_tokens: number | null }, [string]>('SELECT estimated_tokens FROM state_entries WHERE entry_id = ?'); }
  catch { sizeQuery = null; }
  const tokensOf = (entryId: string): number | null => {
    if (!sizeQuery) return null;
    try { return sizeQuery.get(entryId)?.estimated_tokens ?? null; } catch { return null; }
  };
  const rendered: string[] = [];
  const renderedSet = new Set<string>();
  const show = (id: string | null) => { if (id && !renderedSet.has(id)) { renderedSet.add(id); rendered.push(id); } };
  const where = (id: string): keyof typeof TASK_WHERE | null => input.heldFull.has(id) ? 'full' : input.summaryShown.has(id) ? 'summary'
    : input.recentShown.has(id) ? 'recent' : input.curated.has(id) ? 'index' : renderedSet.has(id) ? 'block' : null;
  // The listed line without its "- {id} · " lead, with the entry's size before its summary.
  const rest = (row: SnapshotRow): string => {
    const line = formatListedEntry(navigation(row, data), project);
    const lead = `- ${displayEntryId(row.entry_id, project)} · `;
    const body = line.startsWith(lead) ? line.slice(lead.length) : line;
    const title = String(row.title ?? 'Untitled').replace(/\s+/g, ' ').trim();
    const tokens = tokensOf(row.entry_id);
    const at = body.indexOf(' — ', Math.min(body.length, title.length + 3 + String(row.type).length));
    return at >= 0 && tokens ? `${body.slice(0, at)} · ${tokens} tokens${body.slice(at)}` : body;
  };
  // CP-stm-117 C1: `endpoint` is the line's current endpoint for the cited-entry hop, from this same resolution and memo.
  const row = (n: string, i: number): { full: string; compact: string; shows: string | null; endpoint: string | null } => {
    const id = `${project}:${n}`;
    if (!resolved) return { full: `- ${id} · ${TASK_UNCHECKED}`, compact: `- ${id} · ${TASK_UNCHECKED}`, shows: null, endpoint: null };
    const address = resolved[i];
    const entry = 'stored_id' in address ? data.byId.get(address.stored_id) : undefined;
    if (!entry) return { full: `- ${id} · ${TASK_NOT_FOUND}`, compact: `- ${id} · ${TASK_NOT_FOUND}`, shows: null, endpoint: null };
    const title = String(entry.title ?? 'Untitled').replace(/\s+/g, ' ').trim();
    if (entry.invalid_at !== null) {
      let route: ReturnType<typeof findReplacement>;
      try { route = data.evidence.get(entry.id)!.replacement ??= findReplacement(db, entry.id); }
      catch { return { full: `- ${id} · ${TASK_UNCHECKED}`, compact: `- ${id} · ${TASK_UNCHECKED}`, shows: null, endpoint: null }; }
      const current = route.current ? data.byId.get(route.current) : undefined;
      if (!route.immediate) return { full: `- ${id} · ${TASK_NO_SUCCESSOR} · ${title}`, compact: `- ${id} · ${TASK_NO_SUCCESSOR}`, shows: null, endpoint: null };
      if (!current) return { full: `- ${id} · ${TASK_NOT_ESTABLISHED} · ${title}`, compact: `- ${id} · ${TASK_NOT_ESTABLISHED}`, shows: null, endpoint: null };
      const verb = route.immediate.via === 'merge' ? 'merged into' : 'superseded by';
      const successor = displayEntryId(current.entry_id, project);
      const shown = where(current.entry_id);
      return { full: `- ${id} · ${verb} ${successor} · ${title}${shown ? ` — ${successor} is ${TASK_WHERE[shown]}` : ` — ${successor}: ${rest(current)}`}`,
        compact: `- ${id} · ${verb} ${successor}`, shows: shown ? null : current.entry_id,
        endpoint: isCurrentStartRow(current) ? current.entry_id : null };
    }
    const word = entry.epistemic_status === 'eliminated' ? 'ruled out' : entry.injection_priority === 'ARCHIVE' ? 'record' : 'current';
    const shown = where(entry.entry_id);
    const endpoint = isCurrentStartRow(entry) ? entry.entry_id : null;
    if (shown) return { full: `- ${id} · ${word} · ${title} — ${TASK_WHERE[shown]}`, compact: `- ${id} · ${word}`, shows: null, endpoint };
    return { full: `- ${id} · ${word} · ${rest(entry)}`, compact: `- ${id} · ${word}`, shows: entry.entry_id, endpoint };
  };
  const lines: string[] = [];
  const endpoints: string[] = [];
  let length = heading;
  let omitted = Math.max(0, numbers.length - TASK_NAMED_CAP);
  numbers.slice(0, TASK_NAMED_CAP).forEach((n, i) => {
    // Resolved lazily, so "above" reflects the lines already rendered.
    const line = row(n, i);
    if (line.endpoint && !endpoints.includes(line.endpoint)) endpoints.push(line.endpoint);
    if (length + lineCost(line.full) <= TASK_NAMED_FULL_SHARE * input.capacity && length + lineCost(line.full) + moreReserve <= cap) {
      lines.push(line.full); length += lineCost(line.full); show(line.shows);
    } else if (length + lineCost(line.compact) + moreReserve <= cap) { lines.push(line.compact); length += lineCost(line.compact); }
    else omitted++;
  });
  if (omitted) { const line = taskMoreLine(omitted); lines.push(line); length += lineCost(line); }
  if (!lines.length) return none('empty');
  return { state: 'rendered', lines, chars: length, rendered, named: numbers.length, endpoints };
}

// ─── CP-stm-117 C1: one outgoing citation hop from named entries the start does not show in full ────────────────────

export const TASK_HOP_LINES = 5;
export const TASK_HOP_SHARE = 0.15;

export interface HopEvidence {
  /** Each current named endpoint, in opening order, with the current endpoints its raw content cites. */
  seeds: Array<{ seed: string; targets: string[] }>;
  /** Every current named endpoint: never a hop target, whether its line is full, compact or omitted. */
  named: ReadonlySet<string>;
}

/**
 * Read once per selection: each current named endpoint, in opening order, with the current endpoints its raw content
 * cites (own-project canonical forms only, `ownCitationPattern`; no summaries, short `:N` forms, foreign addresses or
 * second hop), in citation order and once each. Cited addresses are resolved in one batch; a replaced one gives its
 * current successor (`findReplacements`, sharing the selection's memo) when that is a current start row, never the
 * retired row. Throws on a failed read; the caller keeps the named block without a hop.
 */
export function readHopEvidence(db: Database, data: SnapshotData, project: string, uuid: string | null,
  endpoints: readonly string[]): HopEvidence {
  const pattern = ownCitationPattern(project, uuid);
  const cited = endpoints.map(seed => ({ seed, numbers: [...new Set([...(data.byId.get(seed)?.content ?? '').matchAll(pattern)]
    .map(match => match[1]))] }));
  const numbers = [...new Set(cited.flatMap(item => item.numbers))];
  const target = new Map<string, string>();
  if (numbers.length) {
    const resolved = resolveEntryIds(db, numbers.map(n => uuid ? `${uuid}:${n}` : `${project}:${n}`));
    const rows = numbers.map((_, i) => { const address = resolved[i]; return 'stored_id' in address ? data.byId.get(address.stored_id) : undefined; });
    const pending = rows.filter((row): row is SnapshotRow => !!row && row.invalid_at !== null && !data.evidence.get(row.id)!.replacement);
    const routes = pending.length ? findReplacements(db, pending.map(row => row.id)) : new Map();
    for (const row of pending) { const route = routes.get(row.id); if (route) data.evidence.get(row.id)!.replacement = route; }
    numbers.forEach((n, i) => {
      const row = rows[i];
      if (!row) return;
      const current = row.invalid_at === null ? row : (() => {
        const id = data.evidence.get(row.id)!.replacement?.current;
        return id ? data.byId.get(id) : undefined;
      })();
      if (current && isCurrentStartRow(current)) target.set(n, current.entry_id);
    });
  }
  return {
    seeds: cited.map(({ seed, numbers: cites }) => ({ seed, targets: [...new Set(cites.flatMap(n => target.has(n) ? [target.get(n)!] : []))] })),
    named: new Set(endpoints),
  };
}

/**
 * The hop's candidates for one representation, in first-mention order (seed, then citation), each target once with the
 * first seed that cites it: seeds are the named endpoints this start does not show in full (`heldFull`, any held
 * section, profiles included); targets are in the final index pool and are neither a named endpoint nor already shown.
 */
export function hopCandidates(evidence: HopEvidence, heldFull: ReadonlySet<string>, poolIds: ReadonlySet<string>,
  shown: ReadonlySet<string>): Array<{ target: string; seed: string }> {
  const out: Array<{ target: string; seed: string }> = [];
  const seen = new Set<string>();
  for (const { seed, targets } of evidence.seeds) {
    if (heldFull.has(seed)) continue;
    for (const target of targets) {
      if (seen.has(target) || evidence.named.has(target) || !poolIds.has(target) || heldFull.has(target) || shown.has(target)) continue;
      seen.add(target);
      out.push({ target, seed });
    }
  }
  return out;
}

/**
 * Append up to TASK_HOP_LINES cited-entry lines after the named block's own lines (unchanged), with the subheading
 * charged with the first line. Every character counts against floor(TASK_HOP_SHARE × capacity) and the whole block
 * against floor(TASK_BLOCK_SHARE × capacity); a line that does not fit is skipped and the next candidate tried. With no
 * line fitting, the block is returned as it was.
 */
export function appendHop(block: TaskBlock, candidates: ReadonlyArray<{ target: string; seed: string }>, data: SnapshotData,
  project: string, capacity: number): TaskBlock {
  if (block.state !== 'rendered' || !candidates.length) return block;
  const lineCost = (line: string) => line.length + 1;
  const subcap = Math.floor(capacity * TASK_HOP_SHARE);
  const cap = Math.floor(capacity * TASK_BLOCK_SHARE);
  const heading = lineCost(TASK_HOP_HEADING);
  const lines: string[] = [];
  const targets: string[] = [];
  let used = 0;
  for (const { target, seed } of candidates) {
    if (lines.length >= TASK_HOP_LINES) break;
    const row = data.byId.get(target);
    if (!row) continue;
    const line = taskHopLine(navigation(row, data), seed, project);
    const cost = lineCost(line) + (lines.length ? 0 : heading);
    if (used + cost > subcap || block.chars + used + cost > cap) continue;
    lines.push(line); targets.push(target); used += cost;
  }
  if (!lines.length) return block;
  return { ...block, lines: [...block.lines, TASK_HOP_HEADING, ...lines], chars: block.chars + used,
    rendered: [...block.rendered, ...targets], hop: lines.length };
}
