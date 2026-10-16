/** Deterministic Mode-1 presentation; raw entries and delivery revisions are never changed. */
import type {
  InjectionState, InjectionEntry, ListedInjectionEntry, DeltaDetail, AvailableStateEntry,
  SnapshotRepresentation, StartIndexEntry, LimitOrigin, SnapshotEvent,
} from '../types.js';
import { isActiveEntryType } from '../types.js';

export function displayEntryId(entryId: string, projectName: string): string {
  if (!projectName) return entryId;
  const uuidPrefix = entryId.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i);
  return uuidPrefix ? `${projectName}:${entryId.substring(uuidPrefix[0].length)}` : entryId;
}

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
  const heading = `### ${displayId} · ${oneLine(entry.title ?? 'Untitled')}` + (options.limit
    ? `${options.limit.origin ? ` · ${ORIGIN_LABELS[options.limit.origin]}` : ''}${qualifiers(entry)}`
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
  'cited (named by the identity, the status, a standing decision, the backbone or a standing pin above), revised Nd ago ' +
  '(created, or changed in content or status, N days ago), rated useful Nd ago (an agent last rated it useful N days ago), curated (reserved by a curator ' +
  'for a limited time).';
const START_INDEX_HEADING = `\n\n## Index\n${START_INDEX_LEGEND}\n`;

export function formatStartIndexOmission(omitted: number): string {
  return `(${omitted} more current entries not listed; search with sams_search.)`;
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
  return `${holds} Read any listed ID with sams_get_state; search with sams_search. SAMS may notify you when an entry shown here in full later changes; before relying on a listed line or summary, read its entry.`;
}

/** CP-stm-088 B1: names the three origins and the labels B2 prints for them. */
export const LIMIT_FRAMING = 'Standing decisions and the limits they set, each with its scope and source. Each comes from a decision the user made (user decision), an agent\'s proposal the user approved (user-approved), or agents\' derivation from work the user directed, where the user\'s intent is clear (agent-derived); the heading names the origin where one is recorded. They inform your judgment: weigh them with your instructions, and when they conflict, raise it with whoever directed you.';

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
  return `${head}${displayEntryId(event.entry_id, project)} ${oneLine(event.title ?? 'Untitled')}${suffix} (${event.type})${qualifiers(event)} — ${summary}`;
}

/** CP-stm-088 C4: the configured name and models, once per agent. */
function agentDescriptor(name: string, models: string[]): string {
  return `${oneLine(name)} — ${models.map(oneLine).join(', ') || 'model configuration unknown'}`;
}

function renderSnapshotBody(state: InjectionState, wholeTokens: number, modelTokens: number): string {
  const plan = state.snapshot!;
  const meta = state.metadata;
  const project = meta.project_name;
  const full = new Map(fullEntries(state).map(entry => [entry.entry_id, entry]));
  const representation = (item: SnapshotRepresentation, before: string[] = []): string => item.kind === 'summary'
    ? [formatListedEntry(item.entry, project), ...before].join('\n')
    : formatFullEntry(full.get(item.entry_id)!, project, { before });
  const section = (heading: string, parts: string[]): string => parts.length ? `\n\n## ${heading}\n${parts.join('\n\n')}` : '';
  const present: string[] = [];
  const add = (phrase: string, text: string): string => { if (text) present.push(phrase); return text; };
  const missing = meta.missing_model_sections ?? [];
  const projectPhrase = !missing.includes('identity') && !missing.includes('status') ? 'its identity and status'
    : !missing.includes('identity') ? 'its identity' : 'its status';
  let body = add(projectPhrase, section('The project', plan.project.map(id => formatFullEntry(full.get(id)!, project))));
  const limits: string[] = [];
  if (plan.limits.length) limits.push(LIMIT_FRAMING);
  let openQuestions = false;
  for (const limit of plan.limits) {
    if (limit.open_question && !openQuestions) { limits.push('**Open questions on authority**'); openQuestions = true; }
    limits.push(formatFullEntry(full.get(limit.entry_id)!, project, { limit: { origin: limit.origin }, after: limit.source_checks }));
  }
  body += add('standing decisions and limits', section('Standing decisions and limits', limits));
  body += add('how it works', section('How the project works', plan.backbone.map(item => representation(item))));
  const collaborators: string[] = [];
  if (plan.roster_status === 'unknown' && plan.profiles.length) {
    collaborators.push('Configured agent membership is unknown; all current collaborator profiles are shown.');
  }
  for (const profile of plan.profiles) {
    const also = profile.also.map(entry => `also: ${displayEntryId(entry.entry_id, project)} ${oneLine(entry.title ?? 'Untitled')}${qualifiers(entry)}`);
    collaborators.push([representation(profile.representation, [`Agent: ${agentDescriptor(profile.name, profile.models)}`]), ...also].join('\n'));
  }
  if (plan.without_profiles.length) {
    collaborators.push(['Configured agents without a profile:',
      ...plan.without_profiles.map(agent => `- ${agentDescriptor(agent.name, agent.models)}`)].join('\n'));
  }
  if (plan.session_performance_count > 0 || collaborators.length) collaborators.push(
    `Session Performance records: ${plan.session_performance_count}; search with sams_search using type agent_state and section Session Performance.`,
  );
  body += add('its collaborators', section('Collaborators', collaborators));
  body += add('standing pins', section('Standing pins', plan.pins.map(item => representation(item))));
  if (plan.recent.length) {
    // Entries the held model shows above in full or with their summary (also lines show titles only).
    const shown = new Set<string>([...plan.project, ...plan.limits.map(limit => limit.entry_id),
      ...[...plan.backbone, ...plan.pins, ...plan.profiles.map(profile => profile.representation)]
        .map(item => item.kind === 'full' ? item.entry_id : item.entry.entry_id)]);
    const lines = [
      ...(plan.recent.some(event => event.event_count > 1) ? [RECENT_COUNT_LEGEND] : []),
      ...plan.recent.map(event => formatRecentEvent(event, project, shown)),
      `(${plan.changed_last_seven_days} entries changed in the last 7 days; these ${plan.recent.length} go back to ${plan.recent.at(-1)!.event_at.split('T')[0]})`,
    ];
    body += add('recent changes', section('Recent changes', [lines.join('\n')]));
  }
  const indexSection = formatStartIndexSection(plan.index, meta.index_omitted_count ?? 0, project, meta.selected_at!);
  body += add('an index of further entries ranked for this session', indexSection);
  body += add('notifications from other projects',
    section('Notifications', state.notifications.map(n => `- **[${n.from_project}]** (${n.type}): ${n.content}`)));
  body = snapshotOpening(present) + body;
  const indexTokens = indexSection.length / 4;
  const footer = [`*SAMS snapshot complete. ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). Held model and recent changes: ${modelTokens.toFixed(2)} of ${meta.held_model_token_budget} (advisory: any overage is stated below); index: ${indexTokens.toFixed(2)} of ${meta.index_token_budget} (firm).*`];
  if (modelTokens > (meta.held_model_token_budget ?? 0)) footer.push(`Held-model overage: ${(modelTokens - meta.held_model_token_budget!).toFixed(2)} rendered tokens.`);
  if (meta.yielded_sections?.length) footer.push(`Yielded to summaries: ${meta.yielded_sections.join(', ')}.`);
  if (missing.length) footer.push(`This project has no current entry yet for: ${missing.map(s => s === 'standing decisions' ? s : `project ${s}`).join(', ')}.`);
  footer.push(`Current entries by kind (ARCHIVE excluded): ${Object.entries(meta.current_entries_by_type ?? {}).map(([kind, count]) => `${kind}: ${count}`).join(', ') || 'none'}.`);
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
