/** Deterministic Mode-1 presentation; raw entries and delivery revisions are never changed. */
import type {
  InjectionState, InjectionEntry, ListedInjectionEntry, DeltaDetail, AvailableStateEntry,
  SnapshotRepresentation, StartIndexEntry, LimitOrigin, SnapshotEvent, HeldSection,
} from '../types.js';
import { isActiveEntryType } from '../types.js';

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
    return fullEntries(state).length > 0 || plan.backbone.length > 0 || plan.pins.length > 0 ||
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

function formatFullEntry(entry: InjectionEntry, projectName: string, options: FullEntryOptions = {}): string {
  const displayId = displayEntryId(entry.entry_id, projectName);
  // r2 (F12): an unsettled limit reads as the open question it is, matching its group label.
  const limitQualifiers = entry.epistemic_status === 'hypothesis'
    ? ` · open question${entry.confidence !== 0.8 ? ` · confidence ${entry.confidence}` : ''}` : qualifiers(entry);
  const heading = `### ${displayId} · ${oneLine(entry.title ?? 'Untitled')}` + (options.limit
    ? `${options.limit.origin ? ` · ${ORIGIN_LABELS[options.limit.origin]}` : ''}${limitQualifiers}`
    : ` · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)}`);
  const summary = (entry.epistemic_status === 'disputed' || entry.epistemic_status === 'hypothesis') &&
    entry.compact_summary_source === 'agent_generated' && entry.compact_summary
    ? `\nSummary: ${oneLine(entry.compact_summary)}` : '';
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
  const reasons = entry.reserved ? ['curated'] : [
    ...(entry.heads.match ? ['match'] : []), ...(entry.heads.cited ? ['cited'] : []),
    ...(entry.heads.revised ? [`revised ${age(entry.revision_at)}`] : []),
    ...(entry.heads['rated useful'] ? [`rated useful ${age(entry.rated_useful_at)}`] : []),
  ];
  return `${formatListedEntry(entry, projectName)} (${reasons.join(', ')})`;
}

/** CP-stm-088 C2: fixed legend inside the heading, so the fixed overhead charges it to the firm index. */
export const START_INDEX_LEGEND = 'Each line ends with why it is listed: match (similar to this session\'s opening message), ' +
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

/** CP-stm-088 C2: defines the change count, shown only when some line carries one. */
export const RECENT_COUNT_LEGEND = '×N: N recorded changes to the line\'s first entry (creation, content or status revisions, retirement); a retired entry\'s line names its retirement, otherwise its latest change.';

/**
 * CP-stm-088 C1: a replacement row describes the current entry; the retired ID is only the arrow's origin.
 * A row whose described entry is already shown above, in full or with its summary, says so instead of
 * repeating the summary; `shown` is updated as rows render, so a repeated destination prints it once.
 */
function formatRecentEvent(event: SnapshotEvent, project: string, shown: Set<string>): string {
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

/** CP-stm-088 C4: the configured name and models, once per agent. */
function agentDescriptor(name: string, models: string[]): string {
  return `${oneLine(name)} — ${models.map(oneLine).join(', ') || 'model configuration unknown'}`;
}

/** CP-stm-088 r2: the sections that share the held allowance, in priority and render order. */
export const HELD_SECTIONS: readonly HeldSection[] = ['project', 'limits', 'backbone', 'collaborators', 'pins', 'recent'];

/** r2 (F20): the backbone has an order a reader cannot otherwise see. */
const BACKBONE_ORDER = 'Most recently changed first.';

interface SectionBuilder { key: HeldSection | 'index' | 'notifications'; phrase: string; text: () => string }

/** Each section in block order, built on demand: its exact rendered text with its leading separator, or empty. */
function snapshotSectionBuilders(state: InjectionState): SectionBuilder[] {
  const plan = state.snapshot!;
  const meta = state.metadata;
  const project = meta.project_name;
  const full = new Map(fullEntries(state).map(entry => [entry.entry_id, entry]));
  const representation = (item: SnapshotRepresentation, before: string[] = []): string => item.kind === 'summary'
    ? [formatListedEntry(item.entry, project), ...before].join('\n')
    : formatFullEntry(full.get(item.entry_id)!, project, { before });
  const section = (heading: string, parts: string[]): string => parts.length ? `\n\n## ${heading}\n${parts.join('\n\n')}` : '';
  const missing = meta.missing_model_sections ?? [];
  const projectPhrase = !missing.includes('identity') && !missing.includes('status') ? 'its identity and status'
    : !missing.includes('identity') ? 'its identity' : 'its status';
  const limits = (): string => {
    const parts: string[] = [];
    if (plan.limits.length) parts.push(LIMIT_FRAMING);
    let openQuestions = false;
    for (const limit of plan.limits) {
      if (limit.open_question && !openQuestions) { parts.push('**Open questions on authority**'); openQuestions = true; }
      parts.push(formatFullEntry(full.get(limit.entry_id)!, project, { limit: { origin: limit.origin }, after: limit.source_checks }));
    }
    return section('Standing decisions and limits', parts);
  };
  const collaborators = (): string => {
    const parts: string[] = [];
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
        .map(item => item.kind === 'full' ? item.entry_id : item.entry.entry_id)]);
    const lines = [
      ...(plan.recent.some(event => event.event_count > 1) ? [RECENT_COUNT_LEGEND] : []),
      ...plan.recent.map(event => formatRecentEvent(event, project, shown)),
      // r2 (F21): what the lines are, then the wider count, so the two figures do not read as one.
      `(These are the ${plan.recent.length} most recently changed entries, back to ${plan.recent.at(-1)!.event_at.split('T')[0]}; ${plan.changed_last_seven_days} entries changed in the last 7 days.)`,
    ];
    return section('Recent changes', [lines.join('\n')]);
  };
  return [
    { key: 'project', phrase: projectPhrase, text: () => section('The project', plan.project.map(id => formatFullEntry(full.get(id)!, project))) },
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

const SHORTENED_LABELS: Record<'backbone' | 'collaborators' | 'pins', [string, string]> = {
  backbone: ['how the project works', 'least cited first'],
  collaborators: ['collaborator profiles', 'least recently active in this project first'],
  pins: ['kept in view', 'least recently changed or rated useful first'],
};

function renderSnapshotBody(state: InjectionState, wholeTokens: number, modelTokens: number): string {
  const plan = state.snapshot!;
  const meta = state.metadata;
  const sections = snapshotSectionBuilders(state).map(part => ({ ...part, text: part.text() }));
  const body = snapshotOpening(sections.filter(part => part.text).map(part => part.phrase)) + sections.map(part => part.text).join('');
  const indexTokens = sections.find(part => part.key === 'index')!.text.length / 4;
  const missing = meta.missing_model_sections ?? [];
  // r2 (F5, F23): the first line marks the end and names both budgets by what they cover.
  const footer = [`*End of SAMS snapshot: ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). Everything except the index: ${modelTokens.toFixed(2)} of ${meta.held_model_token_budget} (advisory; any overage is stated below). Index: ${indexTokens.toFixed(2)} of ${meta.index_token_budget} (firm).*`];
  if (modelTokens > (meta.held_model_token_budget ?? 0)) footer.push(`Over the advisory allowance by ${(modelTokens - meta.held_model_token_budget!).toFixed(2)} rendered tokens.`);
  const accounts = meta.held_sections ?? [];
  // r2: the curation signal for state-manager; standing decisions never shorten, so their growth crowds the rest.
  const limits = accounts.find(account => account.section === 'limits');
  if ((meta.standing_decisions_over_share ?? 0) > 0 && limits) {
    footer.push(`Standing decisions take ${roundedTokens(limits.used)} rendered tokens, more than their minimum share of ${roundedTokens(limits.minimum)} (${Math.round(limits.share * 100)}% of the room planned for sections after the block's opening, footer and notifications); they are never shortened, so other sections give way when the allowance is full.`);
  }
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
    const indexTokens = state.snapshot ? formatStartIndexSection(state.snapshot.index,
      state.metadata.index_omitted_count ?? 0, state.metadata.project_name, state.metadata.selected_at!).length / 4 : 0;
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
