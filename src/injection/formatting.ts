/** Deterministic Mode-1 presentation; raw entries and delivery revisions are never changed. */
import type {
  InjectionState, InjectionEntry, ListedInjectionEntry, DeltaDetail, AvailableStateEntry,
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
  return [...state.tier_1_content, ...state.tier_2_content].filter(e => isActiveEntryType(e.type));
}

/** Actual section presence, not a count of full bodies or the diagnostic cold-start flag. */
export function hasInjectionSections(state: InjectionState): boolean {
  return fullEntries(state).length > 0 ||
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

function formatFullEntry(entry: InjectionEntry, projectName: string): string {
  const heading = `### ${displayEntryId(entry.entry_id, projectName)} · ${entry.title ?? 'Untitled'} · ${entry.type} · ${ageLabel(entry.staleness_days)}${qualifiers(entry)}`;
  const summary = (entry.epistemic_status === 'disputed' || entry.epistemic_status === 'hypothesis') &&
    entry.compact_summary_source === 'agent_generated' && entry.compact_summary
    ? `\nSummary: ${oneLine(entry.compact_summary)}` : '';
  return `${heading}${summary}\n${shiftEntryHeadings(entry.content)}`;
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
    for (const entry of group) result.push(formatFullEntry(entry, projectName));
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
  sections.push('\n---', `*SAMS injection complete. ${wholeTokens.toFixed(2)} rendered tokens (characters ÷ 4). ${state.metadata.entries_available} additional entries available via search.*`);
  if ((state.metadata.allocation_overage ?? 0) > 0) {
    sections.push(`Stage-1 pre-fill allocation overage: ${state.metadata.allocation_overage} tokens.`);
  }
  return sections.join('\n');
}

function wrapBody(state: InjectionState, body: string): string {
  const open = `<sams:state project="${escapeAttribute(state.metadata.project_name)}" selected="${state.metadata.selected_at ?? ''}" entries="${fullEntries(state).length}">`;
  return `${open}\n${body}\n</sams:state>`;
}

function renderMeasured(state: InjectionState): { body: string; block: string } {
  // Two fixed decimal places represent quarter-token measurements exactly and prevent
  // integer/fractional footer-width oscillation. Starting at zero finds a stable width.
  let tokens = 0;
  for (let i = 0; i < 16; i++) {
    const body = renderBody(state, tokens);
    const block = wrapBody(state, body);
    const measured = block.length / 4;
    if (measured === tokens) return { body, block };
    tokens = measured;
  }
  throw new Error('Mode-1 rendered-size footer did not converge');
}

/** Public body-only formatter; legacy manually assembled JSON may lack selected_at. */
export function formatInjection(state: InjectionState): string { return renderMeasured(state).body; }

/** Shared new-selection wrapper. Saved, pending, and cached strings never pass through it. */
export function formatStateBlock(state: InjectionState): string {
  const selected = state.metadata.selected_at;
  if (!selected || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(selected) ||
      !Number.isFinite(Date.parse(selected))) throw new Error('Mode-1 selection instant is missing or invalid');
  return renderMeasured(state).block;
}

interface HeadingView { line: number; end: number; depth: number; prefix: string; text: string }

/**
 * A presentation-only CommonMark block scan: ATX/Setext headings outside code/raw HTML,
 * retaining quote/list containers and every untouched line's original line ending.
 */
export function shiftEntryHeadings(rawBody: string): string {
  const lines = rawBody.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)?.filter((line, i, all) => line !== '' || i < all.length - 1) ?? [];
  const text = lines.map(line => line.replace(/(?:\r\n|\n|\r)$/, ''));
  const eol = lines.map((line, i) => line.slice(text[i]!.length));
  const headings: HeadingView[] = [];
  let fence: { char: string; count: number; key: string } | null = null;
  let htmlEnd: RegExp | 'blank' | null = null;
  let listIndent = 0;
  let quoteDepth = 0;
  let paragraph: Array<{ line: number; prefix: string; body: string; key: string }> = [];
  for (let i = 0; i < text.length; i++) {
    const original = text[i]!;
    let offset = 0;
    let depth = 0;
    // Strip only actual container syntax; four-space indented code is not a heading.
    while (true) {
      const quote = /^( {0,3})>[ \t]?/.exec(original.slice(offset));
      if (!quote) break;
      offset += quote[0].length;
      depth++;
    }
    if (depth !== quoteDepth) { listIndent = 0; quoteDepth = depth; paragraph = []; }
    const rest = original.slice(offset);
    const marker = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)(?=\S)/.exec(rest);
    if (marker) {
      offset += marker[0].length;
      listIndent = marker[0].length;
      paragraph = [];
    } else if (listIndent && /^\s*$/.test(rest)) {
      paragraph = [];
    } else if (listIndent && rest.startsWith(' '.repeat(listIndent))) {
      offset += listIndent;
    } else if (listIndent) {
      listIndent = 0;
    }
    // Quotes can be nested inside a list item.
    while (true) {
      const quote = /^( {0,3})>[ \t]?/.exec(original.slice(offset));
      if (!quote) break;
      offset += quote[0].length;
      depth++;
    }
    const body = original.slice(offset);
    const prefix = original.slice(0, offset);
    const key = `${depth}:${listIndent}`;
    if (fence && fence.key !== key) fence = null;
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence.char}{${fence.count},}[ \\t]*$`);
      if (close.test(body)) fence = null;
      paragraph = [];
      continue;
    }
    if (htmlEnd) {
      if (htmlEnd === 'blank' ? /^\s*$/.test(body) : htmlEnd.test(body)) htmlEnd = null;
      paragraph = [];
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    if (opening && !(opening[1]![0] === '`' && opening[2]!.includes('`'))) {
      fence = { char: opening[1]![0]!, count: opening[1]!.length, key };
      paragraph = [];
      continue;
    }
    const rawHtml: Array<[RegExp, RegExp | 'blank']> = [
      [/^ {0,3}<(script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
      [/^ {0,3}<!--/, /-->/], [/^ {0,3}<\?/, /\?>/], [/^ {0,3}<![A-Z]/, />/],
      [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
      [/^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i, 'blank'],
    ];
    const html = rawHtml.find(([start]) => start.test(body));
    if (html) {
      if (html[1] === 'blank' || !html[1].test(body)) htmlEnd = html[1];
      paragraph = [];
      continue;
    }
    const atx = /^( {0,3})(#{1,6})(?:[ \t]+(.*)|$)/.exec(body);
    if (atx) {
      const headingText = (atx[3] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      headings.push({ line: i, end: i, depth: atx[2]!.length, prefix: prefix + atx[1], text: headingText });
      paragraph = [];
      continue;
    }
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(body);
    if (underline && paragraph.length && paragraph.every(p => p.key === key)) {
      headings.push({ line: paragraph[0]!.line, end: i, depth: underline[1]![0] === '=' ? 1 : 2,
        prefix: paragraph[0]!.prefix, text: paragraph.map(p => p.body.trim()).join(' ') });
      paragraph = [];
      continue;
    }
    if (/^(?: {4}|\t)/.test(body) || /^\s*$/.test(body) ||
        /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(body)) {
      paragraph = [];
    } else {
      if (paragraph.length && paragraph[0]!.key !== key) paragraph = [];
      paragraph.push({ line: i, prefix, body, key });
    }
  }
  if (headings.length === 0) return rawBody;
  const minimum = Math.min(...headings.map(h => h.depth));
  const output = [...lines];
  for (const heading of headings) {
    const shifted = 4 + heading.depth - minimum;
    const rendered = shifted <= 6 ? `${'#'.repeat(shifted)} ${heading.text}` : `**${heading.text}**`;
    output[heading.line] = heading.prefix + rendered + eol[heading.end];
    for (let i = heading.line + 1; i <= heading.end; i++) output[i] = '';
  }
  return output.join('');
}
