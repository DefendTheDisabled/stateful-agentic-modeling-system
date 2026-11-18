/** Deterministic Mode-1 presentation; raw entries and delivery revisions are never changed. */
import type {
  InjectionState, InjectionEntry, ListedInjectionEntry, DeltaDetail, AvailableStateEntry,
  SnapshotRepresentation, StartIndexEntry, LimitOrigin, SnapshotEvent, HeldSection,
  CitedCurrencyState, SnapshotCurrency, SessionStartSnapshot,
} from '../types.js';
import { isActiveEntryType } from '../types.js';
import { ownCitationPattern } from '../core/citations.js';
import { PROFILE_SUFFICIENT_OCCASIONS } from '../constants.js';

// ─── CP-stm-100: model-visible start strings (CP Appendix A.1–A.2) ─────────────────────────────────────────────────

/** Prefix of a held unit's currency cue (§3.1); the footer's scope line calls the cue by these words. */
export const CURRENCY_CUE_PREFIX = 'Cited here, no longer current: ';
/** What follows a cue item's arrow when there is no current successor to name (§3.1). */
export const CURRENCY_STATE_WORDS: Readonly<Record<'replaced' | 'retired' | 'ruled_out' | 'not_found', string>> = {
  replaced: 'replaced; current successor not found', retired: 'retired; no successor recorded',
  ruled_out: 'ruled out', not_found: 'no such entry',
};
/** Footer (§3.2, prompt-craft B2): the checked scope, printed whenever the check ran. */
export const CURRENCY_SCOPE_LINE = "'Cited here, no longer current' lines check only this project's IDs in held entries and recent changes.";
export const CURRENCY_FAILED_LINE = 'Cited entry IDs: currency not checked (lookup failed).';
/** Footer (§3.2, prompt-craft B3): the status size, with no aim (state-model:1491 v3). */
export const statusSizeLine = (tokens: number): string => `Project status: ${tokens.toLocaleString('en-US')} tokens.`;
/** Part B (§4.1, prompt-craft B4/B5): heading, opening-sentence phrase, pointers and line words. */
export const TASK_HEADING = "This project's entries named in this session's opening message";
export const TASK_PHRASE = "entries named in this session's opening message";
export const TASK_WHERE = {
  full: 'in full below', summary: 'as a summary line below', recent: 'in Recent changes below',
  index: 'in the index below', block: 'above',
} as const;
export const TASK_NOT_FOUND = 'no entry with this ID in this project';
export const TASK_UNCHECKED = 'currency not checked';
export const TASK_NO_SUCCESSOR = 'retired; no successor recorded';
export const TASK_NOT_ESTABLISHED = 'replaced; current successor not found';
export const taskMoreLine = (count: number): string => `(${count} more named IDs not listed.)`;
/** CP-stm-117 C1: the one-line subheading above the cited-entry lines (66 characters; 67 charged with its newline). */
export const TASK_HOP_HEADING = 'Entries the named entries cite, not shown elsewhere in this start.';
/** CP-stm-117 C1: a cited-entry line — the ordinary listed form, then the current named entry whose content cites it. */
export const taskHopLine = (entry: ListedInjectionEntry, seedId: string, project: string): string =>
  `${formatListedEntry(entry, project)} (cited by ${displayEntryId(seedId, project)})`;
/** The block's section text: its separator, heading and lines (the opening sentence names it first). */
export function formatTaskSection(lines: readonly string[] | undefined): string {
  return lines?.length ? `\n\n## ${TASK_HEADING}\n${lines.join('\n')}` : '';
}

/** Occurrence counts a render accumulates for the start's metadata (H-stale, §3.2). */
export interface CitationStats {
  citations: number; ids: Set<string>; by_state: Partial<Record<CitedCurrencyState, number>>;
  /**
   * CP-stm-104 §3.6: when present, the (unit, field, cited) triples of held units' redirects are appended here —
   * citations of a superseded, merged, replaced or retired entry that is not the unit's own predecessor or merged into
   * it. Recent changes lines are not units and add none. Stored entry IDs (`<uuid>:<n>`); may repeat across renders.
   */
  redirects?: Array<StalePointerPair>;
}

/** CP-stm-104: one held unit's citation of a replaced entry: [unit entry ID, field, cited entry ID]. */
export type StalePointerPair = [string, 'content' | 'summary', string];

/** CP-stm-104 §3.4: the cited-entry states a stale-pointer pair records (CP-100's redirect states with a state class). */
export const STALE_POINTER_STATES: ReadonlySet<CitedCurrencyState> = new Set(['superseded', 'merged', 'replaced', 'retired']);

const citationPatterns = new Map<string, RegExp>();
function citationPattern(project: string, uuid: string | null): RegExp {
  const key = `${project}\u0000${uuid ?? ''}`;
  let pattern = citationPatterns.get(key);
  if (!pattern) { pattern = ownCitationPattern(project, uuid); citationPatterns.set(key, pattern); }
  pattern.lastIndex = 0;
  return pattern;
}

/** The cited numbers in a text, in order (used for the exclusions a unit's own lines supply). */
export function citedNumbers(text: string, project: string, uuid: string | null): string[] {
  return [...text.matchAll(citationPattern(project, uuid))].map(match => match[1]);
}

/**
 * CP-stm-100 §3.1: one held unit's cue line from its covered text, or null. `unit` is the unit's own entry number
 * (null on a Recent changes line), `skip` the numbers its own `Source check:` lines or event arrow already name.
 * Redirects come first, in first-citation order; the unit's own predecessors are gathered last.
 */
export function currencyCue(
  text: string, unit: string | null, skip: ReadonlySet<string>, recent: boolean,
  currency: SnapshotCurrency, project: string, stats?: CitationStats, redirectNumbers?: string[],
): string | null {
  if (!currency.checked) return null;
  const redirects: string[] = [], earlier: string[] = [], mergedIn: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(citationPattern(project, currency.uuid))) {
    const number = match[1];
    if (number === unit || skip.has(number)) continue;
    const resolved = currency.states[number];
    if (!resolved || resolved.state === 'current' || resolved.state === 'record') continue;
    if (stats) {
      stats.citations++; stats.ids.add(number);
      stats.by_state[resolved.state] = (stats.by_state[resolved.state] ?? 0) + 1;
    }
    if (seen.has(number)) continue;
    seen.add(number);
    const id = `${project}:${number}`;
    const successor = resolved.current_successor;
    const successorNumber = successor?.split(':').at(-1) ?? null;
    if (!recent && unit !== null && successorNumber === unit && resolved.state === 'superseded') earlier.push(id);
    else if (!recent && unit !== null && successorNumber === unit && resolved.state === 'merged') mergedIn.push(id);
    else {
      redirects.push(`${id} → ${(resolved.state === 'superseded' || resolved.state === 'merged') && successor
        ? displayEntryId(successor, project) : CURRENCY_STATE_WORDS[resolved.state as keyof typeof CURRENCY_STATE_WORDS]}`);
      // CP-stm-104: a held unit's redirect with a state class, for the start sample's stale_pointers.
      if (redirectNumbers && !recent && unit !== null && STALE_POINTER_STATES.has(resolved.state)) redirectNumbers.push(number);
    }
  }
  const tail: string[] = [];
  if (earlier.length) tail.push(`${earlier.length > 1 ? 'earlier versions' : 'earlier version'} of this entry: ${earlier.join(', ')}`);
  if (mergedIn.length) tail.push(`merged into this entry: ${mergedIn.join(', ')}`);
  if (!redirects.length && !tail.length) return null;
  return redirects.length ? `${CURRENCY_CUE_PREFIX}${[...redirects, ...tail].join('; ')}.` : `Cited here, ${tail.join('; ')}.`;
}

const entryNumber = (entryId: string): string => entryId.split(':').at(-1)!;

/**
 * A unit's cue and counts depend only on its covered text and exclusions, which are fixed per unit and form within one
 * selection; the planner renders each section many times, so results are kept per selection's currency object.
 */
const cueCache = new WeakMap<SnapshotCurrency, Map<string, { cue: string | null; stats: CitationStats; redirects: string[] }>>();
/** CP-stm-104: which unit a cue belongs to, for its redirect triples; `field` decides which stored field cited each number. */
interface CueUnit { id: string; field: (number: string) => 'content' | 'summary' }
function unitCue(
  key: string, text: () => string, unit: string | null, skip: ReadonlySet<string>, recent: boolean,
  currency: SnapshotCurrency, project: string, stats?: CitationStats, owner?: CueUnit,
): string | null {
  let cache = cueCache.get(currency);
  if (!cache) { cache = new Map(); cueCache.set(currency, cache); }
  let hit = cache.get(key);
  if (!hit) {
    const own: CitationStats = { citations: 0, ids: new Set(), by_state: {} };
    const redirects: string[] = [];
    hit = { cue: currencyCue(text(), unit, skip, recent, currency, project, own, redirects), stats: own, redirects };
    cache.set(key, hit);
  }
  if (stats) {
    stats.citations += hit.stats.citations;
    for (const id of hit.stats.ids) stats.ids.add(id);
    for (const [state, count] of Object.entries(hit.stats.by_state) as Array<[CitedCurrencyState, number]>) {
      stats.by_state[state] = (stats.by_state[state] ?? 0) + count;
    }
    if (stats.redirects && owner) {
      const prefix = owner.id.slice(0, owner.id.lastIndexOf(':') + 1);
      for (const number of hit.redirects) stats.redirects.push([owner.id, owner.field(number), `${prefix}${number}`]);
    }
  }
  return hit.cue;
}

export function displayEntryId(entryId: string, projectName: string): string {
  if (!projectName) return entryId;
  const uuidPrefix = entryId.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i);
  return uuidPrefix ? `${projectName}:${entryId.substring(uuidPrefix[0].length)}` : entryId;
}

/** Whole rendered tokens with thousands separators, as the over-share line and the Start fit notice print them. */
export const roundedTokens = (value: number) => Math.round(value).toLocaleString('en-US');

function escapeAttribute(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[char]!);
}

function fullEntries(state: InjectionState): InjectionEntry[] {
  return [...state.tier_1_content, ...state.tier_2_content].filter(e =>
    isActiveEntryType(e.type) && e.injection_reason !== 'reintroduction_reference');
}

/** Actual section presence, not a count of full bodies or the diagnostic cold-start flag. */
export function hasInjectionSections(state: InjectionState): boolean {
  if (state.snapshot) {
    const plan = state.snapshot;
    // CP-stm-118 (N3): a pointer limit is a section entry with no full body.
    return fullEntries(state).length > 0 || plan.limits.length > 0 || plan.backbone.length > 0 || plan.pins.length > 0 ||
      plan.profiles.length > 0 || plan.without_profiles.length > 0 || plan.session_performance_count > 0 ||
      plan.recent.length > 0 || plan.index.length > 0 || state.notifications.length > 0 ||
      (state.metadata.missing_model_sections?.length ?? 0) > 0;
  }
  return [...state.tier_1_content, ...state.tier_2_content].some(e => isActiveEntryType(e.type)) ||
    (state.listed_pins ?? []).some(e => isActiveEntryType(e.type)) ||
    (state.delta_summary?.details ?? []).some(e => isActiveEntryType(e.type)) ||
    state.available_state_index.length > 0 || state.notifications.length > 0;
}

function qualifiers(entry: Pick<InjectionEntry, 'confidence' | 'epistemic_status'>): string {
  const status = entry.epistemic_status;
  return (status && status !== 'asserted' && status !== 'verified' ? ` · ${status}` : '') +
    (entry.confidence !== 0.8 ? ` · confidence ${entry.confidence}` : '');
}

function ageLabel(days: number | null | undefined): string {
  return days === null || days === undefined ? 'age unavailable' : `${days}d ago`;
}

function oneLine(value: string): string { return value.replace(/\s+/g, ' ').trim(); }

function summaryView(entry: ListedInjectionEntry): string {
  if (!entry.compact_summary) return 'Summary unavailable';
  const summary = oneLine(entry.compact_summary);
  return entry.compact_summary_source === 'extractive' ? `Extract: ${summary}` : summary;
}

/** DD18: framing only; the exact closing prefix is the sole body transformation. */
function containEntryBody(rawBody: string, displayId: string): string {
  return `<entry id="${escapeAttribute(displayId)}">\n${rawBody.replaceAll('</entry', '<\\/entry')}\n</entry>`;
}

/** CP-stm-088 B2: the words a limit heading shows for its recorded origin. */
const ORIGIN_LABELS: Record<LimitOrigin, string> = {
  'user': 'user decision', 'user-approved': 'user-approved', 'agent-derived': 'agent-derived',
};

interface FullEntryOptions {
  /** Limit form (CP-stm-088 C5): ID and title, then origin and qualifiers; no type or age. */
  limit?: { origin: LimitOrigin | null };
  /** SAMS-rendered lines between the heading and the entry tag (agent line, source cues). */
  before?: string[];
  after?: string[];
}

/** The `Summary:` line a full entry shows outside its body (an unsettled entry's agent summary), or null. */
function generatedSummaryLine(entry: InjectionEntry): string | null {
  return (entry.epistemic_status === 'disputed' || entry.epistemic_status === 'hypothesis') &&
    entry.compact_summary_source === 'agent_generated' && entry.compact_summary
    ? `Summary: ${oneLine(entry.compact_summary)}` : null;
}

/** CP-stm-100 §3.1: a full entry's covered text — its body as rendered and any generated `Summary:` line. */
function fullEntryCoveredText(entry: InjectionEntry): string {
  const generated = generatedSummaryLine(entry);
  return entry.content.replaceAll('</entry', '<\\/entry') + (generated ? `\n${generated}` : '');
}

/** A limit heading's tail after its title (CP-stm-088 C5): origin label, then qualifiers; no type or age. */
function limitHeadingTail(entry: Pick<InjectionEntry, 'confidence' | 'epistemic_status'>, origin: LimitOrigin | null): string {
  // r2 (F12): an unsettled limit reads as the open question it is, matching its group label.
  const limitQualifiers = entry.epistemic_status === 'hypothesis'
    ? ` · open question${entry.confidence !== 0.8 ? ` · confidence ${entry.confidence}` : ''}` : qualifiers(entry);
  return `${origin ? ` · ${ORIGIN_LABELS[origin]}` : ''}${limitQualifiers}`;
}

function formatFullEntry(entry: InjectionEntry, projectName: string, options: FullEntryOptions = {}): string {
  const displayId = displayEntryId(entry.entry_id, projectName);
  const heading = `### ${displayId} · ${oneLine(entry.title ?? 'Untitled')}` + (options.limit
    ? limitHeadingTail(entry, options.limit.origin)
    : ` · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)}`);
  const generated = generatedSummaryLine(entry);
  const summary = generated ? `\n${generated}` : '';
  const update = entry.injection_reason === 'reintroduction_delta' ? '\n[Updated since last injection]' : '';
  const lines = (values: string[] | undefined) => (values ?? []).map(line => `\n${line}`).join('');
  return `${heading}${lines(options.before)}${summary}${update}${lines(options.after)}\n${containEntryBody(entry.content, displayId)}`;
}

export function formatListedEntry(entry: ListedInjectionEntry, projectName: string): string {
  return `- ${displayEntryId(entry.entry_id, projectName)} · ${oneLine(entry.title ?? 'Untitled')} · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)} — ${summaryView(entry)}`;
}

export function formatStartIndexLine(entry: StartIndexEntry, projectName: string, selectedAt: string): string {
  const age = (at: string | null): string => {
    if (!at) return 'age unavailable';
    return `${Math.floor(Date.parse(selectedAt) / 86400000) - Math.floor(Date.parse(at) / 86400000)}d ago`;
  };
  // CP-stm-117 C3: the match head's own ordinal, not a bare label every member of an enabled lane would share.
  const reasons = entry.reserved ? ['curated'] : [
    ...(entry.heads.match ? [`opening #${entry.heads.match}`] : []), ...(entry.heads.cited ? ['cited'] : []),
    ...(entry.heads.revised ? [`revised ${age(entry.revision_at)}`] : []),
    ...(entry.heads['rated useful'] ? [`${entry.rated_useful_carried ? 'earlier version ' : ''}rated useful ${age(entry.rated_useful_at)}`] : []),
  ];
  return `${formatListedEntry(entry, projectName)} (${reasons.join(', ')})`;
}

/** CP-stm-088 C2: fixed legend inside the heading, so the fixed overhead charges it to the firm index (CP-stm-117 C3 wording). */
export const START_INDEX_LEGEND = 'Each line ends with why it is listed: opening #N (meaning rank N for the opening among index-eligible entries; not a relevance check), ' +
  'cited (named by the project\'s identity or status, a standing decision, or an entry under How the project works or Kept in view), revised Nd ago ' +
  '(created, or changed in content or status, N days ago), rated useful Nd ago (an agent last rated it useful N days ago), curated (reserved by a curator ' +
  'for a limited time).';
const START_INDEX_HEADING = `\n\n## Index\n${START_INDEX_LEGEND}\n`;

/** r2 (F6): counts the index's own pool, which excludes everything the block already shows. */
export function formatStartIndexOmission(omitted: number): string {
  return `(${omitted} more current entries were eligible for this index but not listed; search with sams_search.)`;
}

/** Reserve the greatest possible footer width once, independent of the resulting fill. */
export function startIndexOverhead(poolCount: number): number {
  return START_INDEX_HEADING.length + formatStartIndexOmission(poolCount).length;
}

/** Includes the exact section separator: every rendered character is charged to the firm index. */
export function formatStartIndexSection(entries: StartIndexEntry[], omitted: number, project: string, at: string): string {
  if (!entries.length) return '';
  return START_INDEX_HEADING + entries.map(entry => formatStartIndexLine(entry, project, at) + '\n').join('') +
    formatStartIndexOmission(omitted);
}

/** The older host's unchanged reference decision is navigation, not a full source body. */
function formatReintroductionReference(entry: InjectionEntry, projectName: string): string {
  return `- ${displayEntryId(entry.entry_id, projectName)} · ${oneLine(entry.title ?? 'Untitled')} · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)} — ${oneLine(entry.content)}`;
}

/** Includes its own leading/trailing separators: A3 charges these exact rendered bytes. */
export function formatListedPins(entries: ListedInjectionEntry[], projectName: string): string {
  const eligible = entries.filter(e => isActiveEntryType(e.type));
  if (eligible.length === 0) return '';
  return '\n## Listed pins\n' + eligible.map(entry =>
    `- ${displayEntryId(entry.entry_id, projectName)} · ${oneLine(entry.title ?? 'Untitled')} · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)} — ${summaryView(entry)}`,
  ).join('\n') + '\n';
}

const GROUPS = [
  ['project_state', 'Project Identity'], ['constraint', 'Active Constraints'],
  ['working_model', 'Working Model'], ['decision', 'Key Decisions'],
  ['observation', 'Recent Observations'], ['agent_state', 'Agent State'],
  ['todo', 'Tasks'], ['guide', 'Guides'],
] as const;

function formatGroups(entries: InjectionEntry[], projectName: string, scored: boolean): string[] {
  const result: string[] = [];
  for (const [type, heading] of GROUPS) {
    const group = entries.filter(e => e.type === type && isActiveEntryType(e.type));
    if (scored) group.sort((a, b) => (b.relevance_score ?? 0) - (a.relevance_score ?? 0));
    if (group.length === 0) continue;
    result.push(`\n## ${heading}`);
    for (const entry of group) result.push(entry.injection_reason === 'reintroduction_reference'
      ? formatReintroductionReference(entry, projectName) : formatFullEntry(entry, projectName));
  }
  return result;
}

function formatDeltaDetail(detail: DeltaDetail, projectName: string): string {
  const id = displayEntryId(detail.entry_id, projectName);
  const title = detail.title ?? '';
  if (detail.change_type === 'NEW') return `- NEW: ${id} ${title} (${detail.type})`;
  if (detail.change_type === 'UPDATED') return `- UPDATED: ${id} ${title}`;
  const current = detail.current_replacement ?? detail.superseded_by;
  const suffix = current ? ` → ${detail.change_type === 'MERGED' ? 'into ' : ''}${displayEntryId(current, projectName)}`
    : detail.immediate_replacement ? ' (no current successor)' : '';
  return `- ${detail.change_type}: ${id} ${title}${suffix}`;
}

function formatAvailableIndex(entries: AvailableStateEntry[], projectName: string): string {
  const lines = entries.map(e => {
    const displayId = displayEntryId(e.entry_id, projectName);
    const title = e.title ?? e.section ?? 'untitled';
    if (e.compact_summary_source === 'content_passthrough') return `- ${displayId}: ${e.compact_summary}`;
    if (e.compact_summary && e.compact_summary_source === 'agent_generated') {
      return `- ${displayId}: ${title} — ${e.compact_summary} (~${e.estimated_tokens ?? '?'} tokens)`;
    }
    return `- ${displayId}: ${title} (~${e.estimated_tokens ?? '?'} tokens, ${ageLabel(e.staleness_days)})`;
  });
  lines.push('Use `sams_search` or `sams_get_state` to retrieve.');
  return lines.join('\n');
}

function renderBody(state: InjectionState, wholeTokens: number): string {
  if (state.snapshot) return renderSnapshotBody(state, wholeTokens, state.metadata.held_model_tokens ?? 0);
  const sections: string[] = [];
  const projectName = state.metadata.project_name ?? '';
  const date = state.metadata.selected_at?.split('T')[0] ?? 'selection time unavailable';
  sections.push(`## Project State (SAMS Injection — ${fullEntries(state).length} entries, ${date})`);
  const status = state.tier_1_content.find(e => e.entry_id === state.metadata.status_entry_id && isActiveEntryType(e.type));
  if (status) sections.push('\n## Project Identity', formatFullEntry(status, projectName));
  // A5's forced status is first; full pins precede navigation, which precedes scored content.
  sections.push(...formatGroups(state.tier_1_content.filter(e => e !== status), projectName, false));
  const listed = formatListedPins(state.listed_pins ?? [], projectName);
  if (listed) sections.push(listed.slice(0, -1));
  sections.push(...formatGroups(state.tier_2_content, projectName, true));
  const details = state.delta_summary?.details.filter(e => isActiveEntryType(e.type)) ?? [];
  if (details.length) sections.push('\n## Changes Since Last Session', details.map(e => formatDeltaDetail(e, projectName)).join('\n'));
  if (state.available_state_index.length) sections.push('\n## Available State Index', formatAvailableIndex(state.available_state_index, projectName));
  if (state.notifications.length) {
    sections.push('\n## Notifications', ...state.notifications.map(n => `- **[${n.from_project}]** (${n.type}): ${n.content}`));
  }
  sections.push(`\n*SAMS injection complete. ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). ${state.metadata.entries_available} additional entries available via search.*`);
  if ((state.metadata.allocation_overage ?? 0) > 0) {
    sections.push(`Stage-1 pre-fill allocation overage: ${state.metadata.allocation_overage} tokens.`);
  }
  return sections.join('\n');
}

/** CP-stm-088 C3: the opening names exactly the sections this block contains, in their order. */
function snapshotOpening(present: string[]): string {
  const list = present.length <= 2 ? present.join(' and ')
    : `${present.slice(0, -1).join(', ')}, and ${present.at(-1)}`;
  const holds = list
    ? `This is a snapshot of this project's state at session start: ${list}.`
    : "This is a snapshot of this project's state at session start; it has no current entries to show.";
  return `${holds} Read any listed ID with sams_get_state, another project's included; search with sams_search. SAMS may notify you when an entry shown here in full later changes; before relying on a listed line or summary, read its entry.`;
}

/** CP-stm-088 B1: names the three origins and the labels B2 prints for them; r2 (F8) states the order. */
export const LIMIT_FRAMING = 'Standing decisions and the limits they set, each with its scope and source, listed oldest first. Each comes from a decision the user made (user decision), an agent\'s proposal the user approved (user-approved), or agents\' derivation from work the user directed, where the user\'s intent is clear (agent-derived); the heading names the origin where one is recorded. They inform your judgment: weigh them with your instructions, and when they conflict, raise it with whoever directed you.';
/** CP-stm-118 §2.2: the framing when the section has a pointer group; a start without one keeps LIMIT_FRAMING exactly. */
export const LIMIT_FRAMING_GROUPED = LIMIT_FRAMING.replace('listed oldest first.', 'listed oldest first within each group.');
/** CP-stm-118 §2.2: the sub-heading and framing above the pointer lines. */
export const LIMIT_POINTER_FRAMING = '**Limits on particular work** — one line each: the rule\'s heading and what engages it. A line is not the limit: its conditions, grants, who may change it and what its record proves are in the entry. Before you do anything a line names, read the entry with `sams_get_state`. When you delegate such work, name the limit\'s ID in the task, so the recipient\'s start shows it in full. Hooks aid recognition; they are not boundaries.';

/** CP-stm-118 §2.2: a limit on particular work as one line — ID, title, origin and qualifiers, then what engages it. */
export function formatLimitPointer(entryId: string, pointer: NonNullable<SessionStartSnapshot['limits'][number]['pointer']>,
  origin: LimitOrigin | null, projectName: string): string {
  return `- ${displayEntryId(entryId, projectName)} · ${oneLine(pointer.title ?? 'Untitled')}${limitHeadingTail(pointer, origin)}` +
    ` — engages: ${pointer.triggers.join(', ')}`;
}

/** CP-stm-118 §2.2: the footer line, printed only when a start has a pointer or a promoted limit. */
export function limitFormsLine(pointers: number, promoted: number): string {
  return `Limits on particular work: ${pointers} as ${pointers === 1 ? 'a pointer line' : 'pointer lines'}, ${promoted} in full ` +
    `because the opening message names ${promoted === 1 ? 'it' : 'them'}.`;
}

/** CP-stm-088 C2: defines the change count, shown only when some line carries one (CP-stm-117 C2 wording). */
export const RECENT_COUNT_LEGEND = '×N counts lifetime recorded creation, content or status changes and retirements across the entries grouped into a line, not just the last 7 days. “replaces K entries” counts replaced source entries, not events; a line without a current successor still describes the retired entry.';

/** CP-stm-117 C2: whether a line prints a ×N count (a grouped line always does). */
export const recentLineCounted = (event: SnapshotEvent): boolean => event.event_kind === 'changed' || event.event_count > 1;

/** CP-stm-117 §4.2: the footer under Recent changes. */
export const recentFooter = (shown: number, back: string, changed: number): string =>
  `(These ${shown} lines show the most recently changed entries, each entry once with any replaced versions counted, back to ${back}; ${changed} entries changed in the last 7 days.)`;

/**
 * CP-stm-088 C1: a replacement row describes the current entry; the retired ID is only the arrow's origin.
 * A row whose described entry is already shown above, in full or with its summary, says so instead of
 * repeating the summary; `shown` is updated as rows render, so a repeated destination prints it once.
 * CP-stm-117 C2: a grouped row (`changed`) describes its current endpoint once, with no arrow or predecessor IDs, the
 * lifetime count of its members' recorded events and how many replaced entries it counts.
 */
function formatRecentEvent(event: SnapshotEvent, project: string, shown: Set<string>): string {
  if (event.event_kind === 'changed') {
    const summary = shown.has(event.entry_id) ? '(shown above)' : summaryView(event);
    shown.add(event.entry_id);
    const k = event.replaced_entries ?? 0;
    return `- ${event.event_at.split('T')[0]} · changed ×${event.event_count} · ${displayEntryId(event.entry_id, project)} ` +
      `${oneLine(event.title ?? 'Untitled')} (${event.type})${qualifiers(event)} — ${summary} (replaces ${k} ${k === 1 ? 'entry' : 'entries'})`;
  }
  const head = `- ${event.event_at.split('T')[0]} · ${event.event_kind}${event.event_count > 1 ? ` ×${event.event_count}` : ''} · `;
  const current = event.current_replacement;
  const described = current ?? event;
  const summary = shown.has(described.entry_id) ? '(shown above)' : summaryView(described);
  shown.add(described.entry_id);
  if (current) {
    return `${head}${displayEntryId(event.entry_id, project)} → ${displayEntryId(current.entry_id, project)} ` +
      `${oneLine(current.title ?? 'Untitled')} (${current.type})${qualifiers(current)} — ${summary}`;
  }
  const suffix = event.has_replacement_route ? ' (no current successor)' : '';
  // r2 (F11): a retired entry's own summary describes what it was, not what is current.
  const was = (event.event_kind === 'invalidated' || event.has_replacement_route) && summary !== '(shown above)' ? 'summary when retired: ' : '';
  return `${head}${displayEntryId(event.entry_id, project)} ${oneLine(event.title ?? 'Untitled')}${suffix} (${event.type})${qualifiers(event)} — ${was}${summary}`;
}

/** CP-stm-126 §7.2: the Collaborators legend, defining the occasion once. */
export const COLLABORATORS_LEGEND = 'Assessed occasions here, by agent and model. An occasion is one director session\'s '
  + `rated assessments on one UTC day; (<${PROFILE_SUFFICIENT_OCCASIONS}) marks fewer than the ${PROFILE_SUFFICIENT_OCCASIONS} counted as enough. Counts are assessments, not measures of `
  + 'ability. A replaced model shows only where its replacement is recorded. Principals and state-manager have no '
  + 'cards; for a Principal, a partner card on the same model, where there is one, is evidence from related work.';
/** CP-stm-126 §7.5: the unknown-roster form's opening line. */
export const COLLABORATORS_UNKNOWN_ROSTER = 'Configured agent membership is unknown; each role\'s assessed models are '
  + 'listed with their occasion counts here (an occasion is one director session\'s rated assessments on one UTC day), '
  + 'without profile bodies or replaced models.';

function indent(text: string, prefix: string): string {
  return text.split('\n').map(line => `${prefix}${line}`).join('\n');
}

/** CP-stm-088 C4: the configured name and models, once per agent. */
function agentDescriptor(name: string, models: string[]): string {
  return `${oneLine(name)} — ${models.map(oneLine).join(', ') || 'model configuration unknown'}`;
}

/** CP-stm-088 r2: the sections that share the held allowance, in priority and render order. */
export const HELD_SECTIONS: readonly HeldSection[] = ['project', 'limits', 'backbone', 'collaborators', 'pins', 'recent'];

/** r2 (F20): the backbone has an order a reader cannot otherwise see. */
const BACKBONE_ORDER = 'Most recently changed first.';

interface SectionBuilder { key: HeldSection | 'task' | 'index' | 'notifications'; phrase: string; text: () => string }

/**
 * Each section in block order, built on demand: its exact rendered text with its leading separator, or empty.
 * CP-stm-100: held units carry their currency cue; `stats`, when given, accumulates the marked occurrences.
 */
function snapshotSectionBuilders(state: InjectionState, stats?: CitationStats): SectionBuilder[] {
  const plan = state.snapshot!;
  const meta = state.metadata;
  const project = meta.project_name;
  const full = new Map(fullEntries(state).map(entry => [entry.entry_id, entry]));
  const currency = plan.currency;
  const cue = (key: string, text: () => string, unit: string | null, skip: ReadonlySet<string> = new Set(), recent = false, owner?: CueUnit): string | null =>
    currency ? unitCue(key, text, unit, skip, recent, currency, project, stats, owner) : null;
  // CP-stm-104: a full unit's citation sits in its content unless only its generated Summary line carries it.
  // A full unit's covered text is its content plus, for an unsettled entry only, a generated Summary line; so without
  // that line every citation is in the content, and the content is scanned at most once per unit otherwise (G-PERF).
  const fullOwner = (entry: InjectionEntry): CueUnit => {
    let inContent: Set<string> | null = null;
    const summaryLine = generatedSummaryLine(entry) !== null;
    return { id: entry.entry_id,
      field: number => !summaryLine || (inContent ??= new Set(currency ? citedNumbers(entry.content, project, currency.uuid) : [])).has(number)
        ? 'content' : 'summary' };
  };
  const fullCue = (entry: InjectionEntry): string[] => {
    const line = cue(`full:${entry.entry_id}`, () => fullEntryCoveredText(entry), entryNumber(entry.entry_id), undefined, false, fullOwner(entry));
    return line ? [line] : [];
  };
  const representation = (item: SnapshotRepresentation, before: string[] = []): string => {
    if (item.kind === 'summary') {
      const line = formatListedEntry(item.entry, project);
      const marked = cue(`summary:${line}`, () => line, entryNumber(item.entry.entry_id), undefined, false,
        { id: item.entry.entry_id, field: () => 'summary' });
      return [line, ...before, ...(marked ? [`  ${marked}`] : [])].join('\n');
    }
    const entry = full.get(item.entry_id)!;
    return formatFullEntry(entry, project, { before, after: fullCue(entry) });
  };
  const section = (heading: string, parts: string[]): string => parts.length ? `\n\n## ${heading}\n${parts.join('\n\n')}` : '';
  const missing = meta.missing_model_sections ?? [];
  const ownPhrase = !missing.includes('identity') && !missing.includes('status') ? 'its identity and status'
    : !missing.includes('identity') ? 'its identity' : 'its status';
  // CP-stm-100 C1: after the task block, "its identity" would read as the task's.
  const projectPhrase = plan.task?.lines.length ? ownPhrase.replace(/^its /, "the project's ") : ownPhrase;
  const limits = (): string => {
    const parts: string[] = [];
    // CP-stm-118: pointer lines form one group, after the full limits and before open questions (plan order).
    const pointers = plan.limits.filter(limit => limit.pointer);
    if (plan.limits.length) parts.push(pointers.length ? LIMIT_FRAMING_GROUPED : LIMIT_FRAMING);
    let openQuestions = false;
    let pointerGroup = false;
    for (const limit of plan.limits) {
      if (limit.pointer) {
        if (!pointerGroup) {
          parts.push([LIMIT_POINTER_FRAMING, ...pointers.map(item => formatLimitPointer(item.entry_id, item.pointer!, item.origin, project))].join('\n'));
          pointerGroup = true;
        }
        continue;
      }
      if (limit.open_question && !openQuestions) { parts.push('**Open questions on authority**'); openQuestions = true; }
      const entry = full.get(limit.entry_id)!;
      // A limit's own Source check lines already state their sources' replacements (§3.1 exclusion).
      const skip = new Set(limit.source_checks.flatMap(line => currency ? citedNumbers(line, project, currency.uuid) : []));
      const marked = cue(`limit:${entry.entry_id}:${[...skip].join(',')}`, () => fullEntryCoveredText(entry), entryNumber(entry.entry_id), skip, false, fullOwner(entry));
      parts.push(formatFullEntry(entry, project, { limit: { origin: limit.origin },
        after: [...limit.source_checks, ...(marked ? [marked] : [])] }));
    }
    return section('Standing decisions and limits', parts);
  };
  const collaborators = (): string => {
    const parts: string[] = [];
    if (plan.collaborators) {
      // CP-stm-126 §7.2: legend, then each roster agent's cards; written pair profiles render with their card as the
      // Agent: line; a predecessor's profile follows its line as a summary only (§7.4).
      const grouped = plan.collaborators;
      if (grouped.unknown_roster?.length) parts.push([COLLABORATORS_UNKNOWN_ROSTER, ...grouped.unknown_roster].join('\n'));
      if (grouped.headings.length) {
        const byPair = new Map(plan.profiles.map(profile => [profile.name, profile]));
        const blocks: string[] = [COLLABORATORS_LEGEND];
        for (const heading of grouped.headings) {
          const lines: string[] = [`**${oneLine(heading.agent)}**`];
          for (const line of heading.lines) {
            if (line.kind === 'text') lines.push(line.text);
            else if (line.kind === 'predecessor') {
              lines.push(line.summary ? `${line.text}\n${indent(representation({ kind: 'summary', entry: line.summary }), '    ')}` : line.text);
            } else {
              const profile = byPair.get(line.pair)!;
              const also = profile.also.map(entry => `also: ${displayEntryId(entry.entry_id, project)} ${oneLine(entry.title ?? 'Untitled')}${qualifiers(entry)}`);
              lines.push([representation(profile.representation, [line.agent_line]), ...also].join('\n'));
            }
          }
          blocks.push(lines.join('\n'));
        }
        parts.push(blocks.join('\n'));
      }
      if (plan.session_performance_count > 0 || parts.length) parts.push(
        `Session Performance records (assessments of single sessions): ${plan.session_performance_count}; search with sams_search using type agent_state and section Session Performance.`,
      );
      return section('Collaborators', parts);
    }
    if (plan.roster_status === 'unknown' && plan.profiles.length) {
      parts.push('Configured agent membership is unknown; all current collaborator profiles are shown.');
    }
    for (const profile of plan.profiles) {
      const also = profile.also.map(entry => `also: ${displayEntryId(entry.entry_id, project)} ${oneLine(entry.title ?? 'Untitled')}${qualifiers(entry)}`);
      parts.push([representation(profile.representation, [`Agent: ${agentDescriptor(profile.name, profile.models)}`]), ...also].join('\n'));
    }
    if (plan.without_profiles.length) {
      parts.push(['Configured agents without a profile:',
        ...plan.without_profiles.map(agent => `- ${agentDescriptor(agent.name, agent.models)}`)].join('\n'));
    }
    if (plan.session_performance_count > 0 || parts.length) parts.push(
      `Session Performance records (assessments of single sessions): ${plan.session_performance_count}; search with sams_search using type agent_state and section Session Performance.`,
    );
    return section('Collaborators', parts);
  };
  const recent = (): string => {
    if (!plan.recent.length) return '';
    // Entries the block shows above in full or with their summary (also lines show titles only).
    const shown = new Set<string>([...plan.project, ...plan.limits.map(limit => limit.entry_id),
      ...[...plan.backbone, ...plan.pins, ...plan.profiles.map(profile => profile.representation)]
        .map(item => item.kind === 'full' ? item.entry_id : item.entry.entry_id),
      ...(plan.collaborators?.headings ?? []).flatMap(heading => heading.lines.flatMap(line =>
        line.kind === 'predecessor' && line.summary ? [line.summary.entry_id] : []))]);
    const lines = [
      ...(plan.recent.some(recentLineCounted) ? [RECENT_COUNT_LEGEND] : []),
      ...plan.recent.map(event => {
        const line = formatRecentEvent(event, project, shown);
        // CP-stm-100 §3.1: a Recent changes line names two entries, so its cue never says "this entry".
        const skip = new Set([entryNumber(event.entry_id), ...(event.current_replacement ? [entryNumber(event.current_replacement.entry_id)] : [])]);
        const marked = cue(`recent:${line}`, () => line, null, skip, true);
        return marked ? `${line}\n  ${marked}` : line;
      }),
      // r2 (F21): what the lines are, then the wider count, so the two figures do not read as one.
      recentFooter(plan.recent.length, plan.recent.at(-1)!.event_at.split('T')[0], plan.changed_last_seven_days),
    ];
    return section('Recent changes', [lines.join('\n')]);
  };
  return [
    { key: 'task', phrase: TASK_PHRASE, text: () => formatTaskSection(plan.task?.lines) },
    { key: 'project', phrase: projectPhrase, text: () => section('The project', plan.project.map(id => {
      const entry = full.get(id)!;
      return formatFullEntry(entry, project, { after: fullCue(entry) });
    })) },
    { key: 'limits', phrase: 'standing decisions and limits', text: limits },
    { key: 'backbone', phrase: 'how it works', text: () => section('How the project works',
      plan.backbone.length ? [BACKBONE_ORDER, ...plan.backbone.map(item => representation(item))] : []) },
    { key: 'collaborators', phrase: 'its collaborators', text: collaborators },
    // r2 (F24): SAMS's internal word "pins" collides with projects' own vocabulary.
    { key: 'pins', phrase: 'entries kept in view', text: () => section('Kept in view', plan.pins.map(item => representation(item))) },
    { key: 'recent', phrase: 'recent changes', text: recent },
    { key: 'index', phrase: 'an index of further entries ranked for this session',
      text: () => formatStartIndexSection(plan.index, meta.index_omitted_count ?? 0, project, meta.selected_at!) },
    { key: 'notifications', phrase: 'notifications from other projects',
      text: () => section('Notifications', state.notifications.map(n => `- **[${n.from_project}]** (${n.type}): ${n.content}`)) },
  ];
}

/** CP-stm-088 r2: one held section's rendered characters for a plan, as the allowance planner measures it. */
export function heldSectionLength(state: InjectionState, key: HeldSection): number {
  return snapshotSectionBuilders(state).find(part => part.key === key)!.text().length;
}

/** CP-stm-100 §3.2: the marked occurrences in the held sections as this plan renders them (H-stale metadata). */
export function heldCitationStats(state: InjectionState): NonNullable<InjectionState['metadata']['held_cited_not_current']> {
  return heldCitations(state).stats;
}

/**
 * CP-stm-100 §3.2 with CP-stm-104 §3.6: the H-stale counts and, from the same single render of the held sections, the
 * held units' redirect triples — deduplicated, sorted by unit then cited number. Counts are unchanged by the triples.
 */
export function heldCitations(state: InjectionState): {
  stats: NonNullable<InjectionState['metadata']['held_cited_not_current']>; redirects: StalePointerPair[];
} {
  const stats: CitationStats = { citations: 0, ids: new Set(), by_state: {}, redirects: [] };
  for (const part of snapshotSectionBuilders(state, stats)) if ((HELD_SECTIONS as readonly string[]).includes(part.key)) part.text();
  return {
    stats: { citations: stats.citations, entries: stats.ids.size, by_state: stats.by_state, checked: state.snapshot?.currency?.checked ?? false },
    redirects: sortStalePointers(stats.redirects!),
  };
}

const trailingNumber = (id: string): number => Number(id.slice(id.lastIndexOf(':') + 1));
/** CP-stm-104: one entry per (unit, field, cited); sorted by unit number, then cited number, then field. */
export function sortStalePointers(pairs: readonly StalePointerPair[]): StalePointerPair[] {
  const seen = new Map<string, StalePointerPair>();
  for (const pair of pairs) seen.set(pair.join('\u0000'), pair);
  return [...seen.values()].sort((a, b) => trailingNumber(a[0]) - trailingNumber(b[0]) || a[0].localeCompare(b[0])
    || trailingNumber(a[2]) - trailingNumber(b[2]) || a[2].localeCompare(b[2]) || a[1].localeCompare(b[1]));
}

const SHORTENED_LABELS: Record<'backbone' | 'collaborators' | 'pins', [string, string]> = {
  backbone: ['how the project works', 'least cited first'],
  collaborators: ['collaborator profiles', 'least recently assessed first'],
  pins: ['kept in view', 'least recently changed or rated useful first'],
};

function renderSnapshotBody(state: InjectionState, wholeTokens: number, modelTokens: number): string {
  const plan = state.snapshot!;
  const meta = state.metadata;
  const sections = snapshotSectionBuilders(state).map(part => ({ ...part, text: part.text() }));
  const body = snapshotOpening(sections.filter(part => part.text).map(part => part.phrase))
    + (meta.embedding_notice ? `\n\n${meta.embedding_notice}` : '') + sections.map(part => part.text).join('');
  // CP-stm-100 §4.2: one navigation count, the task block and the index together, charged to the firm allotment.
  const taskText = sections.find(part => part.key === 'task')!.text;
  const indexTokens = (taskText.length + sections.find(part => part.key === 'index')!.text.length) / 4;
  const missing = meta.missing_model_sections ?? [];
  // r2 (F5, F23): the first line marks the end and names both budgets by what they cover.
  const footer = [taskText
    ? `*End of SAMS snapshot: ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). Everything except the task block and the index: ${modelTokens.toFixed(2)} of ${meta.held_model_token_budget} (advisory; any overage is stated below). Task block and index: ${indexTokens.toFixed(2)} of ${meta.index_token_budget} (firm).*`
    : `*End of SAMS snapshot: ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). Everything except the index: ${modelTokens.toFixed(2)} of ${meta.held_model_token_budget} (advisory; any overage is stated below). Index: ${indexTokens.toFixed(2)} of ${meta.index_token_budget} (firm).*`];
  if (modelTokens > (meta.held_model_token_budget ?? 0)) footer.push(`Over the advisory allowance by ${(modelTokens - meta.held_model_token_budget!).toFixed(2)} rendered tokens.`);
  // CP-stm-100 §3.2: after the overage line when present, so the first line's "stated below" keeps its referent next.
  if (plan.currency) footer.push(plan.currency.checked ? CURRENCY_SCOPE_LINE : CURRENCY_FAILED_LINE);
  if (meta.status_tokens !== undefined) footer.push(statusSizeLine(meta.status_tokens));
  const accounts = meta.held_sections ?? [];
  // r2: the curation signal for state-manager; standing decisions never shorten, so their growth crowds the rest.
  const limits = accounts.find(account => account.section === 'limits');
  if ((meta.standing_decisions_over_share ?? 0) > 0 && limits) {
    footer.push(`Standing decisions take ${roundedTokens(limits.used)} rendered tokens, more than their minimum share of ${roundedTokens(limits.minimum)} (${Math.round(limits.share * 100)}% of the room planned for sections after the block's opening, footer and notifications); they are never shortened, so other sections give way when the allowance is full.`);
  }
  // CP-stm-118: only when the start has a pointer or promoted limit, so other starts stay as they were.
  const pointerCount = plan.limits.filter(limit => limit.pointer).length;
  const promotedCount = plan.limits.filter(limit => limit.promoted).length;
  if (pointerCount || promotedCount) footer.push(limitFormsLine(pointerCount, promotedCount));
  const shortened = accounts.filter(account => account.shortened > 0 && account.section in SHORTENED_LABELS).map(account => {
    const [label, order] = SHORTENED_LABELS[account.section as keyof typeof SHORTENED_LABELS];
    return `${label}: ${account.shortened} of ${account.entries} as summary lines, ${order}`;
  });
  const recentCut = accounts.find(account => account.section === 'recent' && account.shortened > 0);
  if (recentCut) shortened.push(`recent changes: ${recentCut.entries - recentCut.shortened} of ${recentCut.entries} lines kept, oldest cut first`);
  if (shortened.length) footer.push(`Shortened to fit the allowance — ${shortened.join('; ')}.`);
  if (missing.length) footer.push(`This project has no current entry yet for: ${missing.map(s => s === 'standing decisions' ? s : `project ${s}`).join(', ')}.`);
  footer.push('Status is shown unless it is asserted or verified; confidence is shown unless it is 0.8.');
  footer.push(`Current entries by kind, not counting archived entries or Session Performance records: ${Object.entries(meta.current_entries_by_type ?? {}).map(([kind, count]) => `${kind}: ${count}`).join(', ') || 'none'}.`);
  if (plan.index_state === 'disabled') footer.push('Index disabled: index_token_budget is 0.');
  if (plan.index_state === 'below_floor') footer.push('Index omitted: its allotment cannot fit the heading, footer and one whole line.');
  if (plan.index_state !== 'rendered' && (meta.index_omitted_count ?? 0) > 0) footer.push(formatStartIndexOmission(meta.index_omitted_count ?? 0));
  const demand = meta.index_unserved_curated_count ?? 0;
  if ((meta.index_token_budget ?? 0) > 0 && demand > 0) footer.push(demand === 1
    ? '(1 active curated entry not served by the reserved half; it still competes by rank.)'
    : `(${demand} active curated entries not served by the reserved half; they still compete by rank.)`);
  return body + '\n\n' + footer.join('\n');
}

function wrapBody(state: InjectionState, body: string): string {
  // CP-stm-088 C7: no `entries` attribute; a count of full bodies read as the project's entry count.
  const open = `<sams:state project="${escapeAttribute(state.metadata.project_name)}" selected="${state.metadata.selected_at ?? ''}">`;
  return `${open}\n${body}\n</sams:state>`;
}

export function measureStateBlock(state: InjectionState): { body: string; block: string; modelTokens: number; indexTokens: number } {
  // Two fixed decimal places represent quarter-token measurements exactly and prevent
  // integer/fractional footer-width oscillation. Starting at zero finds a stable width.
  let tokens = 0;
  let modelTokens = 0;
  for (let i = 0; i < 16; i++) {
    const body = state.snapshot ? renderSnapshotBody(state, tokens, modelTokens) : renderBody(state, tokens);
    const block = wrapBody(state, body);
    const measured = block.length / 4;
    const indexTokens = state.snapshot ? (formatTaskSection(state.snapshot.task?.lines).length + formatStartIndexSection(state.snapshot.index,
      state.metadata.index_omitted_count ?? 0, state.metadata.project_name, state.metadata.selected_at!).length) / 4 : 0;
    const nextModel = measured - indexTokens;
    if (measured === tokens && nextModel === modelTokens) return { body, block, modelTokens, indexTokens };
    tokens = measured;
    modelTokens = nextModel;
  }
  throw new Error('Mode-1 rendered-size footer did not converge');
}

/** Public body-only formatter; legacy manually assembled JSON may lack selected_at. */
export function formatInjection(state: InjectionState): string { return measureStateBlock(state).body; }

/** Shared new-selection wrapper. Saved, pending, and cached strings never pass through it. */
export function formatStateBlock(state: InjectionState): string {
  const selected = state.metadata.selected_at;
  if (!selected || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(selected) ||
      !Number.isFinite(Date.parse(selected))) throw new Error('Mode-1 selection instant is missing or invalid');
  return measureStateBlock(state).block;
}
