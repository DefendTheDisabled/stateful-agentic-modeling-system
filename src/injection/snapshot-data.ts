/** CP-stm-085: one selection-local read of state and semantic event evidence. No writes. */
import type { Database } from 'bun:sqlite';
import type { EntryType, EpistemicStatus, InjectionEntry, LimitOrigin, ListedInjectionEntry, SnapshotEvent } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import { eventAgeDays, eventTimeMs } from '../core/entry-events.js';
import { findReplacement, findReplacements, type Replacement } from '../core/replacement.js';
import { resolveEntryIds } from '../read/tools.js';
import { computeContentHash } from './anti-feedback.js';
import { computeObservedRevision } from './revision.js';
import { displayEntryId } from './formatting.js';
import { CARRIED_RATING_LIFE_ACTIVE_DAYS, LIMIT_REACH_ALL_TAG, LIMIT_REACH_SCOPED_TAG } from '../constants.js';
import { ownCitationPattern } from '../core/citations.js';

export const DAY_MS = 86_400_000;

/** These reads also serve transient sams_status handles; never retain statements in Bun's query cache. */
function snapshotRows<T>(db: Database, sql: string): T[] {
  const statement = db.prepare<T, []>(sql);
  try { return statement.all(); } finally { statement.finalize(); }
}

export interface SnapshotRow {
  id: number; entry_id: string; type: EntryType; section: string | null;
  title: string | null; content: string; compact_summary: string | null;
  metadata: string | null; confidence: number; epistemic_status: EpistemicStatus;
  foundational: number; injection_priority: string; subject_id: string | null;
  created_at: string; invalid_at: string | null; tags: string | null;
  /** CP-stm-118: the declared trigger phrases (JSON array), as stored. */
  triggers: string | null;
}

export interface SemanticEvent {
  at: number; kind: 'created' | 'revised' | 'status changed'; sequence: number;
}

export interface EntryEvidence {
  semantic: SemanticEvent[];
  latest: number | null;
  replacement: Replacement | null;
}

export interface SnapshotData {
  rows: SnapshotRow[];
  byId: Map<string, SnapshotRow>;
  evidence: Map<number, EntryEvidence>;
  selectedAt: string;
  selectedMs: number;
}

export function isSessionPerformance(row: Pick<SnapshotRow, 'type' | 'section'>): boolean {
  return row.type === 'agent_state' && row.section?.split('/')[0]?.trim() === 'Session Performance';
}

export function isProfile(row: Pick<SnapshotRow, 'type' | 'section'>): boolean {
  return row.type === 'agent_state' && row.section === 'Performance Patterns';
}

const ORIGIN_TAGS: ReadonlyMap<string, LimitOrigin> = new Map([
  ['origin-user', 'user'], ['origin-user-approved', 'user-approved'], ['origin-agent-derived', 'agent-derived'],
]);

/** CP-stm-088 B2: exactly one distinct exact `origin-*` tag names the origin; none or several name nothing. */
export function limitOrigin(tags: string | null): LimitOrigin | null {
  let parsed: unknown;
  try { parsed = JSON.parse(tags ?? '[]'); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const found = new Set(parsed.flatMap(tag => typeof tag === 'string' && ORIGIN_TAGS.has(tag) ? [ORIGIN_TAGS.get(tag)!] : []));
  return found.size === 1 ? [...found][0] : null;
}

/**
 * CP-stm-118: the reach tag a limit records — `all` or `scoped` when exactly one distinct exact reach tag is present;
 * null with neither, both, or unreadable tags (an untagged limit).
 */
export function limitReachTag(tags: string | null): 'all' | 'scoped' | null {
  let parsed: unknown;
  try { parsed = JSON.parse(tags ?? '[]'); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const all = parsed.includes(LIMIT_REACH_ALL_TAG), scoped = parsed.includes(LIMIT_REACH_SCOPED_TAG);
  return all === scoped ? null : all ? 'all' : 'scoped';
}

/** CP-stm-118 §2.2: `scoped` only when the limit's one reach tag is scoped; every other case shows the limit in full. */
export function limitReach(tags: string | null): 'scoped' | 'full' {
  return limitReachTag(tags) === 'scoped' ? 'scoped' : 'full';
}

/** CP-stm-118: a limit's trigger phrases as a pointer line shows them: the non-blank strings, each on one line. */
export function triggerPhrases(triggers: string | null | undefined): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(triggers ?? '[]'); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap(phrase => typeof phrase === 'string' && phrase.trim() ? [phrase.replace(/\s+/g, ' ').trim()] : []);
}

export function isCurrentStartRow(row: Pick<SnapshotRow, 'invalid_at' | 'injection_priority' | 'epistemic_status'>): boolean {
  return row.invalid_at === null && row.injection_priority !== 'ARCHIVE' &&
    row.epistemic_status !== 'eliminated' && row.epistemic_status !== 'superseded';
}

export function readSnapshotData(db: Database, selectedAt: string): SnapshotData {
  const selectedMs = eventTimeMs(selectedAt);
  if (selectedMs === null) throw new Error('Invalid snapshot selection instant');
  const rows = snapshotRows<SnapshotRow>(db, `
    SELECT id, entry_id, type, section, title, content, compact_summary, metadata,
           confidence, epistemic_status, foundational, injection_priority, subject_id,
           created_at, invalid_at, tags, triggers
    FROM state_entries WHERE type IN (${ENTRY_TYPES.map(t => `'${t}'`).join(',')})
  `).filter(row => isActiveEntryType(row.type));
  const byId = new Map(rows.map(row => [row.entry_id, row]));
  const evidence = new Map<number, EntryEvidence>();
  for (const row of rows) {
    const created = eventTimeMs(row.created_at);
    const semantic: SemanticEvent[] = created !== null && created <= selectedMs
      ? [{ at: created, kind: 'created', sequence: 0 }] : [];
    evidence.set(row.id, { semantic, latest: semantic[0]?.at ?? null, replacement: null });
  }
  // Only field/time/identity/initial-retirement flags cross the boundary: no old/new bodies.
  const history = snapshotRows<{
    state_entry_id: number; sequence_number: number; field_changed: string; created_at: string;
    initial_content: number; retirement_status: number;
  }>(db, `
    SELECT sh.state_entry_id, sh.sequence_number, sh.field_changed, sh.created_at,
           (sh.field_changed = 'content' AND sh.old_value IS NULL) AS initial_content,
           (sh.field_changed = 'epistemic_status' AND sh.new_value = 'superseded'
             AND se.invalid_at IS NOT NULL) AS retirement_status
    FROM state_history sh JOIN state_entries se ON se.id = sh.state_entry_id
    WHERE se.type IN (${ENTRY_TYPES.map(t => `'${t}'`).join(',')})
      AND sh.field_changed IN ('content', 'epistemic_status')
      AND sh.old_value IS NOT sh.new_value
    ORDER BY sh.state_entry_id, sh.sequence_number
  `);
  for (const record of history) {
    const entry = evidence.get(record.state_entry_id);
    const at = eventTimeMs(record.created_at);
    if (!entry || at === null || at > selectedMs) continue;
    if (record.initial_content) {
      // Initial history witnesses creation, never a second revision.
      if (!entry.semantic.some(event => event.kind === 'created')) {
        entry.semantic.push({ at, kind: 'created', sequence: record.sequence_number });
      }
    } else if (!record.retirement_status) {
      entry.semantic.push({ at, kind: record.field_changed === 'content' ? 'revised' : 'status changed',
        sequence: record.sequence_number });
    }
  }
  for (const entry of evidence.values()) {
    entry.semantic.sort((a, b) => b.at - a.at || b.sequence - a.sequence);
    entry.latest = entry.semantic[0]?.at ?? null;
  }
  return { rows, byId, evidence, selectedAt, selectedMs };
}

export function isoInstant(at: number): string { return new Date(Math.floor(at)).toISOString(); }

function summarySource(metadata: string | null): string | null {
  try {
    const source: unknown = JSON.parse(metadata ?? '{}')?.compact_summary_source;
    return typeof source === 'string' ? source : null;
  } catch { return null; }
}

export function navigation(row: SnapshotRow, data: SnapshotData): ListedInjectionEntry {
  const latest = data.evidence.get(row.id)?.latest ?? null;
  return {
    entry_id: row.entry_id, type: row.type, section: row.section, title: row.title,
    confidence: row.confidence, epistemic_status: row.epistemic_status,
    compact_summary: row.compact_summary, compact_summary_source: summarySource(row.metadata),
    staleness_days: eventAgeDays(latest === null ? null : isoInstant(latest), data.selectedAt),
  };
}

export function fullEntry(row: SnapshotRow, data: SnapshotData): InjectionEntry {
  return { ...navigation(row, data), content: row.content, injection_type: 'initial',
    canonical_hash: computeContentHash(row.content),
    observed_revision: computeObservedRevision(row.content, row.epistemic_status, row.invalid_at) };
}

/** Frozen event keys, not modified_at or lexical display-ID order. */
export function newestCreated(a: SnapshotRow, b: SnapshotRow): number {
  return (eventTimeMs(b.created_at) ?? -Infinity) - (eventTimeMs(a.created_at) ?? -Infinity) || b.id - a.id;
}

export function latestEventOrder(data: SnapshotData, a: SnapshotRow, b: SnapshotRow): number {
  return (data.evidence.get(b.id)?.latest ?? -Infinity) - (data.evidence.get(a.id)?.latest ?? -Infinity) ||
    a.entry_id.localeCompare(b.entry_id);
}

function replacement(db: Database, row: SnapshotRow, data: SnapshotData): Replacement {
  const evidence = data.evidence.get(row.id)!;
  return evidence.replacement ??= findReplacement(db, row.id);
}

export function recentEvents(
  db: Database, data: SnapshotData, visibleProfile: (row: SnapshotRow) => boolean,
): { events: SnapshotEvent[]; sevenDayCount: number } {
  // CP-stm-117 (5, reuse findReplacements): resolve every eligible retired row's replacement in one pass before the
  // loop. Each result is identical to findReplacement's, but a chain's shared suffix is walked once rather than once per
  // retired version (on a real project copy, about 7.6 s of per-row walks became about 0.3 s). The results fill the
  // selection's memo, which the named block and the cited-entry hop also read.
  const pending = data.rows.filter(row => {
    if (row.invalid_at === null || data.evidence.get(row.id)!.replacement !== null) return false;
    const retiredAt = eventTimeMs(row.invalid_at);
    return retiredAt !== null && retiredAt <= data.selectedMs && !isSessionPerformance(row) && visibleProfile(row);
  });
  if (pending.length) {
    const routes = findReplacements(db, pending.map(row => row.id));
    for (const row of pending) data.evidence.get(row.id)!.replacement = routes.get(row.id)!;
  }
  const projected: Array<SnapshotEvent & { at: number }> = [];
  const namedCreations = new Set<string>();
  const changed = new Set<string>();
  for (const row of data.rows) {
    if (isSessionPerformance(row) || !visibleProfile(row) ||
        (row.invalid_at === null && row.injection_priority === 'ARCHIVE')) continue;
    const evidence = data.evidence.get(row.id)!;
    const retiredAt = eventTimeMs(row.invalid_at);
    const isRetired = row.invalid_at !== null;
    if (isRetired && (retiredAt === null || retiredAt > data.selectedMs)) continue;
    const allTimes = [...evidence.semantic.map(e => e.at), ...(isRetired ? [retiredAt!] : [])];
    if (allTimes.some(at => at >= data.selectedMs - 7 * DAY_MS)) changed.add(row.entry_id);
    const latest = evidence.semantic[0];
    if (!isRetired && !latest) continue;
    const route = isRetired ? replacement(db, row, data) : null;
    if (route?.immediate) namedCreations.add(route.immediate.entry_id);
    const destination = route?.current ? data.byId.get(route.current) : undefined;
    projected.push({
      ...navigation(row, data), at: isRetired ? retiredAt! : latest!.at,
      event_at: isoInstant(isRetired ? retiredAt! : latest!.at),
      event_kind: isRetired ? route?.immediate?.via === 'supersede' ? 'superseded'
        : route?.immediate?.via === 'merge' ? 'merged' : 'invalidated' : latest!.kind,
      event_count: evidence.semantic.length + (isRetired ? 1 : 0),
      current_replacement: destination ? navigation(destination, data) : null,
      has_replacement_route: route?.immediate !== null && route?.immediate !== undefined,
    });
  }
  // CP-stm-117 C2: before the cap, every projected row of any age is grouped by its current endpoint (never by title,
  // topic or subject). A group with a replaced source becomes one line describing the endpoint: its newest member's time,
  // the members' lifetime recorded events summed (an eligible endpoint's own counted once; a retirement is never also a
  // status revision) and how many replaced sources it counts. Grouping comes before successor-creation suppression, so
  // an eligible endpoint's creation is counted in its group rather than suppressed away. A row with no current endpoint
  // keeps its own key and its retirement wording; the seven-day count above is of source rows, unchanged.
  const groups = new Map<string, Array<SnapshotEvent & { at: number }>>();
  for (const event of projected) {
    const key = event.current_replacement?.entry_id ?? event.entry_id;
    const members = groups.get(key);
    if (members) members.push(event); else groups.set(key, [event]);
  }
  const lines: Array<SnapshotEvent & { at: number }> = [];
  for (const members of groups.values()) {
    const replaced = members.filter(event => event.current_replacement !== null);
    if (!replaced.length) {
      // Only the row keyed by its own ID: its existing form. Suppress a creation already explained by retirement,
      // never a later revision/status event.
      for (const event of members) if (event.event_kind !== 'created' || !namedCreations.has(event.entry_id)) lines.push(event);
      continue;
    }
    const at = Math.max(...members.map(event => event.at));
    lines.push({
      ...replaced[0].current_replacement!, at, event_at: isoInstant(at), event_kind: 'changed',
      event_count: members.reduce((sum, event) => sum + event.event_count, 0), replaced_entries: replaced.length,
      current_replacement: null, has_replacement_route: false,
    });
  }
  const events = lines.sort((a, b) => b.at - a.at || a.entry_id.localeCompare(b.entry_id))
    .slice(0, 25).map(({ at: _at, ...event }) => event);
  return { events, sevenDayCount: changed.size };
}

export interface CheckedCitation { address: string; checkedMs: number | null; endOfDay: boolean }

/**
 * CP-stm-089 C4: a current source marks its citing limit only when it is now disputed, eliminated or superseded and
 * its status changed after the check. Content revisions are assimilations, reviewed by state-manager's cascade review
 * (its citation-shaped citer search), not by this cue.
 */
const FLAGGED_SOURCE_STATUSES = new Set<string>(['disputed', 'eliminated', 'superseded']);

export function parseCheckedCitations(content: string): CheckedCitation[] {
  const result: CheckedCitation[] = [];
  const pattern = /\[([A-Za-z0-9][A-Za-z0-9_.-]*:[1-9][0-9]*)\s*·\s*checked\s+([^\]\r\n]+)\]/g;
  for (const match of content.matchAll(pattern)) {
    const time = match[2].trim();
    const endOfDay = /^\d{4}-\d{2}-\d{2}$/.test(time);
    const checkedMs = endOfDay
      ? (() => { const day = eventTimeMs(time); return day === null ? null : day + DAY_MS; })()
      : eventTimeMs(time);
    result.push({ address: match[1], checkedMs, endOfDay });
  }
  return result;
}

export function checkedCitationCues(db: Database, data: SnapshotData, limits: SnapshotRow[], projectName: string): Map<string, string[]> {
  const occurrences = new Map(limits.map(row => [row.entry_id, parseCheckedCitations(row.content)]));
  const addresses = [...new Set([...occurrences.values()].flat().map(c => c.address))];
  const localPrefixes = new Set(db.query<{ value: string }, []>(
    "SELECT value FROM project_meta WHERE key IN ('project_uuid','project_id','project_name')",
  ).all().map(row => row.value));
  localPrefixes.add(projectName);
  const localAddresses = addresses.filter(address => localPrefixes.has(address.split(':')[0]));
  const resolvedAddresses = resolveEntryIds(db, localAddresses);
  const resolutions = new Map(localAddresses.map((address, i) => [address, resolvedAddresses[i]]));
  const result = new Map<string, string[]>();
  for (const limit of limits) {
    const cues: string[] = [];
    for (const citation of occurrences.get(limit.entry_id)!) {
      const resolved = resolutions.get(citation.address);
      // CP-stm-088 r2 (F7, F16): each state names the cited source, not the limit that cites it.
      let state: string | null = null;
      if (!resolved) state = "another project's entry, not rechecked at session start";
      else if ('error' in resolved) state = 'source unavailable at start';
      else {
        const source = data.byId.get(resolved.stored_id);
        if (!source) state = 'source unavailable at start';
        else if (source.invalid_at !== null) {
          const route = replacement(db, source, data);
          state = route.immediate ? route.current
            ? `source ${route.immediate.via === 'merge' ? 'merged into' : 'superseded by'} ${route.current === limit.entry_id
              ? 'this entry' : displayEntryId(route.current, projectName)}`
            : 'source retired with no current successor'
            : 'source invalidated';
        } else if (citation.checkedMs === null) state = 'source unavailable at start';
        else if (FLAGGED_SOURCE_STATUSES.has(source.epistemic_status) &&
          data.evidence.get(source.id)!.semantic.some(event => event.kind === 'status changed' &&
            (citation.endOfDay ? event.at >= citation.checkedMs! : event.at > citation.checkedMs!))) {
          state = `source became ${source.epistemic_status} after its check time`;
        }
      }
      const citedDisplayId = resolutions.has(citation.address) ? displayEntryId(citation.address, projectName) : citation.address;
      if (state) cues.push(`Source check: ${citedDisplayId} — ${state}`);
    }
    result.set(limit.entry_id, cues);
  }
  return result;
}

export interface RatingEvidence { at: number; score: number; carried?: true }

/** CP-stm-102 §3.2: one predicate for the start and curation class; the last argument tests alternative compiled lives. */
export function carriedRatingWithinLife(
  event: RatingEvidence, renewed: number, days: Array<{ day: number; firstStart: number }>, at: number,
  lifeActiveDays = CARRIED_RATING_LIFE_ACTIVE_DAYS,
): boolean {
  return subsequentActiveDays(days, event.at, at) < 30 &&
    subsequentActiveDays(days, Math.max(event.at, renewed), at) < lifeActiveDays;
}

export function readRatings(db: Database, selectedMs: number): Map<number, RatingEvidence[]> {
  const result = new Map<number, RatingEvidence[]>();
  const rows = snapshotRows<{ state_entry_id: number; created_at: string; useful_score: number }>(db, `
    SELECT state_entry_id, created_at, useful_score FROM retrieval_feedback
    WHERE retrieval_mode IN ('search','context','activation','direct_get')
  `);
  for (const row of rows) {
    const at = eventTimeMs(row.created_at);
    if (at === null || at > selectedMs || !Number.isFinite(row.useful_score)) continue;
    const values = result.get(row.state_entry_id) ?? [];
    values.push({ at, score: row.useful_score });
    result.set(row.state_entry_id, values);
  }
  for (const values of result.values()) values.sort((a, b) => a.at - b.at || a.score - b.score);
  return result;
}

/**
 * CP-stm-090 B-C1: every rating of a current entry and of the versions it superseded or merged, at their original
 * times (state-model:1337: ratings follow the subject; decay, not editing, wears them down). The production form of
 * report 70's carried view (frozen hook `scripts/partb-m1/r70-hooks.ts`, sha256 f49e8321…, `readEdges`/`carried`):
 * - events exactly as `readRatings` reads them (modes, finite score, time at or before selection), with feedback IDs;
 * - edges over every `state_entries` row, not only the active types: supersede A -> B when B.supersedes_id = A.id; merge
 *   A -> H for a `state_lineage` row whose source A is listed in H's `metadata.merge_sources` by stored entry ID or by
 *   display form `<project>:<n>`. A lineage row without that witness is a derivation (`source_entry_id`) and never
 *   carries. Edges are not time-filtered: like the rest of the composer, carry follows the rows present (CP D12);
 * - the cut: an edge into a row whose metadata declares `subject_continuity: 'different'` is dropped (production only;
 *   report 70's databases hold no declaration, CP D8);
 * - each current start row walks its own predecessors with its own visited set (cycles end; diamonds and shared
 *   ancestors deliver each event once per head, by feedback ID).
 * An entry without carried events keeps `readRatings`' (time, score) order; a head with carried events is ordered
 * (time, feedback ID). With no edge the result deep-equals `readRatings(db, data.selectedMs)`.
 */
export function readCarriedRatings(db: Database, data: SnapshotData, days?: Array<{ day: number; firstStart: number }>,
  out?: { mentionsUnobserved?: boolean }): Map<number, RatingEvidence[]> {
  const events = new Map<number, Array<{ id: number; at: number; score: number }>>();
  for (const row of snapshotRows<{ id: number; state_entry_id: number; created_at: string; useful_score: number }>(db, `
    SELECT id, state_entry_id, created_at, useful_score FROM retrieval_feedback
    WHERE retrieval_mode IN ('search','context','activation','direct_get')
  `)) {
    const at = eventTimeMs(row.created_at);
    if (at === null || at > data.selectedMs || !Number.isFinite(row.useful_score)) continue;
    const list = events.get(row.state_entry_id) ?? [];
    list.push({ id: row.id, at, score: row.useful_score });
    events.set(row.state_entry_id, list);
  }
  const result = new Map<number, RatingEvidence[]>();
  for (const [rowId, list] of events) {
    result.set(rowId, [...list].sort((a, b) => a.at - b.at || a.score - b.score).map(({ at, score }) => ({ at, score })));
  }
  const rows = snapshotRows<{ id: number; entry_id: string; supersedes_id: number | null; metadata: string | null }>(db,
    'SELECT id, entry_id, supersedes_id, metadata FROM state_entries');
  const byId = new Map(rows.map(row => [row.id, row]));
  const parsed = (metadata: string | null): Record<string, unknown> | null => {
    try { const value = JSON.parse(metadata ?? '{}'); return value !== null && typeof value === 'object' ? value : null; }
    catch { return null; }
  };
  const cut = (rowId: number) => parsed(byId.get(rowId)!.metadata)?.subject_continuity === 'different';
  const name = snapshotRows<{ value: string }>(db, "SELECT value FROM project_meta WHERE key = 'project_name'")[0]?.value ?? null;
  const edges = new Map<string, { from: number; to: number }>();
  for (const row of rows) {
    if (row.supersedes_id !== null && byId.has(row.supersedes_id)) edges.set(`${row.supersedes_id}->${row.id}`, { from: row.supersedes_id, to: row.id });
  }
  for (const link of snapshotRows<{ s: number; h: number }>(db,
    'SELECT source_state_entry_id AS s, synthesized_state_entry_id AS h FROM state_lineage')) {
    const head = byId.get(link.h); const source = byId.get(link.s);
    if (!head || !source) continue;
    const sources = parsed(head.metadata)?.merge_sources;
    const number = source.entry_id.split(':').at(-1);
    if (Array.isArray(sources) && (sources.includes(source.entry_id) || (name !== null && sources.includes(`${name}:${number}`)))) {
      edges.set(`${link.s}->${link.h}`, { from: link.s, to: link.h });
    }
  }
  const predecessors = new Map<number, number[]>();
  for (const edge of edges.values()) {
    if (cut(edge.to)) continue;
    const list = predecessors.get(edge.to) ?? [];
    list.push(edge.from);
    predecessors.set(edge.to, list);
  }
  for (const row of data.rows) {
    if (!isCurrentStartRow(row) || !predecessors.has(row.id)) continue;
    const seen = new Set<number>([row.id]);
    const stack = [...predecessors.get(row.id)!];
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(predecessors.get(next) ?? []));
    }
    const union = new Map<number, { id: number; at: number; score: number; carried: boolean }>();
    for (const event of events.get(row.id) ?? []) union.set(event.id, { ...event, carried: false });
    for (const id of seen) if (id !== row.id) for (const event of events.get(id) ?? []) if (!union.has(event.id)) union.set(event.id, { ...event, carried: true });
    if (union.size === (events.get(row.id)?.length ?? 0)) continue;
    result.set(row.id, [...union.values()].sort((a, b) => a.at - b.at || a.id - b.id)
      .map(({ at, score, carried }) => carried ? { at, score, carried: true as const } : { at, score }));
  }
  if (!days) return result;
  // CP-stm-102 C-2 (3.2): a carried rating >= 0.4 counts while A(e.at) < 30 and A(max(e.at, U(H))) < L.
  const t = data.selectedMs;
  const A = (x: number) => subsequentActiveDays(days, x, t);
  const L = CARRIED_RATING_LIFE_ACTIVE_DAYS;
  const sensitive = [...result].filter(([, list]) => list.some(e => e.carried && e.score >= 0.4 && A(e.at) >= L && A(e.at) < 30))
    .map(([id]) => id);
  const use = sensitive.length ? readCarryUse(db, data, sensitive, out) : new Map<number, number>();
  for (const [id, list] of result) {
    if (!list.some(e => e.carried)) continue;
    const renewed = use.get(id) ?? -Infinity;
    result.set(id, list.filter(e => !e.carried || e.score < 0.4 || carriedRatingWithinLife(e, renewed, days, t)));
  }
  return result;
}

/**
 * CP-stm-102 C-2: the latest renewal event U(H) of each listed head in (H's creation, t]: (r) an own rating >= 0.4 recorded
 * after creation; (c) the creation of a later row, created at or before t, whose content names H (display or stored form,
 * case-insensitive, token-bounded); (t) the creation of the retained session_message_embeddings row for a dialogue-index
 * chunk naming H, strictly before t's second. Fetches are never read. A failed dialogue-index read sets
 * `out.mentionsUnobserved` and contributes no mention events. Prepared statements are finalized before return.
 */
export function readCarryUse(db: Database, data: SnapshotData, heads: number[], out?: { mentionsUnobserved?: boolean }): Map<number, number> {
  const t = data.selectedMs;
  const use = new Map<number, number>();
  const rowById = new Map(data.rows.map(row => [row.id, row]));
  const created = new Map<number, number>();
  for (const id of heads) { const at = eventTimeMs(rowById.get(id)?.created_at ?? null); if (at !== null) created.set(id, at); }
  const live = heads.filter(id => created.has(id));
  if (!live.length) return use;
  const renew = (id: number, at: number) => use.set(id, Math.max(use.get(id) ?? -Infinity, at));
  const meta = (key: string) => {
    const statement = db.prepare<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?');
    try { return statement.get(key)?.value ?? null; } finally { statement.finalize(); }
  };
  const name = meta('project_name');
  const uuid = meta('project_uuid');
  // CP-stm-100's shared matcher keeps the cited lane, held currency and carry renewal on the same ID boundaries.
  const pattern = ownCitationPattern(name ?? '', uuid);
  const byNumber = new Map<string, number[]>();
  for (const id of live) {
    const n = rowById.get(id)!.entry_id.split(':').at(-1)!;
    const list = byNumber.get(n) ?? []; list.push(id); byNumber.set(n, list);
  }
  // (r) own ratings
  const ratings = db.prepare<{ state_entry_id: number; created_at: string; useful_score: number }, []>(`
    SELECT state_entry_id, created_at, useful_score FROM retrieval_feedback
    WHERE retrieval_mode IN ('search','context','activation','direct_get') AND useful_score >= 0.4`);
  try {
    for (const row of ratings.all()) {
      const c = created.get(row.state_entry_id); const at = eventTimeMs(row.created_at);
      if (c !== undefined && at !== null && at > c && at <= t) renew(row.state_entry_id, at);
    }
  } finally { ratings.finalize(); }
  if (!name && !uuid) return use;
  // (c) citations in later-created rows
  const earliest = Math.min(...live.map(id => created.get(id)!));
  for (const row of data.rows) {
    const at = eventTimeMs(row.created_at);
    if (at === null || at <= earliest || at > t) continue;
    for (const n of new Set([...String(row.content ?? '').matchAll(pattern)].map(m => m[1]))) {
      for (const id of byNumber.get(n) ?? []) if (row.id !== id && at > created.get(id)!) renew(id, at);
    }
  }
  // (t) dialogue-index mentions
  const tSecond = Math.floor(t / 1000) * 1000;
  let mentions: ReturnType<Database['prepare']> | null = null;
  const mentionUse = new Map<number, number>();
  try {
    mentions = db.prepare(`SELECT e.created_at AS at, f.content AS content FROM session_content_fts f
      JOIN session_message_embeddings e ON e.session_id = f.session_id AND e.message_index = f.message_id AND e.chunk_index = f.chunk_index
      WHERE session_content_fts MATCH ?`);
    for (const [n, ids] of byNumber) {
      for (const row of mentions.all(`"${n}"`) as Array<{ at: string; content: string }>) {
        if (![...String(row.content ?? '').matchAll(pattern)].some(m => m[1] === n)) continue;
        const at = eventTimeMs(row.at);
        if (at === null || at >= tSecond) continue;
        for (const id of ids) if (at > created.get(id)!) mentionUse.set(id, Math.max(mentionUse.get(id) ?? -Infinity, at));
      }
    }
    for (const [id, at] of mentionUse) renew(id, at);
  } catch {
    if (out) out.mentionsUnobserved = true;
  } finally { mentions?.finalize(); }
  return use;
}

/** CP-stm-102 C-2 (5.1): a current `disputed` entry has none of its ratings, own or carried, counted at session start. */
export function suspendDisputed(ratings: Map<number, RatingEvidence[]>, rows: SnapshotRow[]): Map<number, RatingEvidence[]> {
  const result = new Map(ratings);
  for (const row of rows) if (row.epistemic_status === 'disputed' && isCurrentStartRow(row)) result.set(row.id, []);
  return result;
}

/**
 * CP-stm-088 r2: the latest session start in this project by each agent, at or before selection
 * (`sessions.primary_agent`, which SAMS records for every session, direct or delegated).
 */
export function readAgentActivity(db: Database, selectedMs: number): Map<string, number> {
  const latest = new Map<string, number>();
  for (const row of db.query<{ primary_agent: string | null; started_at: string }, []>(
    'SELECT primary_agent, started_at FROM sessions WHERE primary_agent IS NOT NULL').all()) {
    const at = eventTimeMs(row.started_at);
    if (at === null || at > selectedMs) continue;
    latest.set(row.primary_agent!, Math.max(latest.get(row.primary_agent!) ?? at, at));
  }
  return latest;
}

/** Earliest start on each UTC date, preserving the instant when that date begins to count. */
export function readActiveDays(db: Database, selectedMs: number): Array<{ day: number; firstStart: number }> {
  const earliest = new Map<number, number>();
  for (const row of snapshotRows<{ started_at: string }>(db, 'SELECT started_at FROM sessions')) {
    const at = eventTimeMs(row.started_at);
    if (at === null || at > selectedMs) continue;
    const day = Math.floor(at / DAY_MS);
    earliest.set(day, Math.min(earliest.get(day) ?? at, at));
  }
  return [...earliest].map(([day, firstStart]) => ({ day, firstStart })).sort((a, b) => a.day - b.day);
}

export function subsequentActiveDays(days: Array<{ day: number; firstStart: number }>, renewed: number, at: number): number {
  const after = Math.floor(renewed / DAY_MS);
  return days.reduce((count, date) => count + Number(date.day > after && date.firstStart <= at), 0);
}
