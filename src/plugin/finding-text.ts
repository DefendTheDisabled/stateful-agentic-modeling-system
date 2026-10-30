/**
 * CP-stm-104 §9: the single home of every agent-visible string of the Search Console loop's state-manager surface —
 * the sams_finding description and argument descriptions, its replies and refusals, the item notice and the
 * suspension notice. Wording changes here pass G-TEXT and the reading checks (CP §10).
 */

export const FINDING_DESCRIPTION = [
  "Record a SAMS check line a director forwarded, or your outcome for the item SAMS offered you or an earlier record. SAMS check lines and repair items are recorded only with this tool, not with sams_sql. Records let SAMS stop offering settled items and check that repairs reached later sessions; they never change an entry, so make a correction with your write tools before you record it as repaired. Only this project's entries are recorded: for another project's entry, record nothing, and correct it with target_project under the ordinary rules or report it to your director.",
  "record: a forwarded stale or unfindable line, from its kind to its end without the list dash or the from-tag, with the agent and session that wrote it. When you settle it in this request, before or after recording it, give the outcome: repaired (diagnosis content, or stale_pointer or matching) when you corrected the entry through ordinary evolution, with repaired_entry if you superseded it; or no_change (no_defect, or insufficient_evidence when you read the report's source and it does not show the entry wrong). Settle a line when your request's mandate covers it; under a narrowed request, record it unsettled and SAMS offers it to a later session. A misled line arrives as a rating, not a record.",
  "resolve: no_change (diagnosis historical, no_defect or insufficient_evidence); repaired (stale_pointer or matching: an in-place sams_update you made in this session fixed it, written as your own work, without your caller's on_behalf_of fields, when SAMS offered the item); routed (content, structural, a stale_pointer in a working model, or matching that needs a working model's title changed; tell your director); deferred (with a reason; offered again after 72 hours). A reported line you settle under your request takes the outcomes listed under record, or routed or deferred. When a routed item's owner has since made the change, resolve it as owner_repaired with the entry that now carries it, or owner_no_change.",
].join('\n');

export const FINDING_ARGS = {
  action: 'record or resolve',
  item: 'the item as the offer or console names it',
  kind: 'stale or unfindable',
  entry_id: 'the entry the line is about',
  line: 'the line from its kind to its end',
  reported_by_agent: 'the agent that wrote the line',
  reported_by_session: 'the session that wrote the line',
  forwarded_by: "the director that forwarded it, if not the writer, as '<session ID> / <agent>' from your request's on_behalf_of fields",
  outcome: '',
  diagnosis: '',
  reason: 'why, in a sentence or two; always given',
  repaired_entry: "the entry now carrying the correction, when it is the target's successor",
  trigger: 'for resolve — notice: you took up the item SAMS offered in your instructions; request: your caller asked for this item',
  correction: "the write that made the correction — the history_id an update returned, or the new entry's ID for a supersession or merge; required when more than one write qualifies",
  caller_request: "completed, not_completed or unknown: the caller's request when you took up the item",
  tool_calls: 'tool calls the item took, from its first read through this call, not counting the request\'s own work',
} as const;

/** §9.5: the sams_status description's added sentence and the console_days argument (every agent sees these). */
export const STATUS_CONSOLE_SENTENCE = "With console_days, returns instead a bounded read-only console of search, session-start currency and repair-queue figures, for reviewing SAMS's own health.";
export const STATUS_CONSOLE_DAYS = 'Days of records the console covers, 1 to 42.';

/** §9.5: the reply to an offer repair whose write kept the caller's attribution. */
export const FINDING_CALLER_ATTRIBUTION_NOTE = "Recorded as a repair of the offered item; the record stands. Its write carried your caller's on_behalf_of fields: write later offered items as your own work, without them.";

/** §9.5: a refusal; `allowed` names the outcome and diagnosis pairs the item accepts. */
export function findingRefusal(reason: string, allowed: string): string {
  return `sams_finding refused: ${reason}. For this item it accepts: ${allowed}.`;
}

/** §3.6: the capacity refusal. */
export const FINDING_RECORD_FULL = 'record full';

// ─── §9.4 the item notice ────────────────────────────────────────

export const ITEM_NOTICE_OPENING = "## Item to check\n\nSAMS has one item that may need a small repair. Your request comes first: consider the item only when the request's work is done, before you report. Leave it when the request is read-only or urgent, when the caller explicitly limits you to its task (as Session-start model curation item 11 treats a Start fit notice), when your request superseded or rewrote the entry the item would change, or when it would take more than about 10K tokens of reading beyond what your session-start state still shows in your context, or more than six tool calls of its own. For this item alone, this notice is your authority to make the repair below under the ordinary write rules; make it as your own work, without your caller's on_behalf_of fields. If you already recorded an outcome for this item in this session, leave it.";

export const ITEM_NOTICE_CLOSING = 'Record the outcome with sams_finding: action "resolve", trigger "notice", for the item named above. If you leave the item, record nothing; record a deferral only when you looked into it and want the reason kept.';

export interface StalePointerBlock {
  unit: string; type: string; tokens: number; version: number; cited: string; stateClass: string;
  current: string | null; currentTokens: number | null; sentence: string; earlierRepairAt: string | null;
  workingModel: boolean; status: boolean; checked: boolean; summaryField: boolean;
}

export function stalePointerBlock(b: StalePointerBlock): string {
  const retired = b.current === null;
  const lines = [
    `${b.unit} (${b.type}, about ${b.tokens} tokens, version ${b.version}) cites ${b.cited}, now ${b.stateClass}${b.current ? `; its current successor is ${b.current}${b.currentTokens !== null ? `, about ${b.currentTokens} tokens` : ''}` : ''}.`,
    `Sentence: "${b.sentence}"`,
  ];
  if (b.earlierRepairAt) lines.push(`Earlier repair at ${b.earlierRepairAt}; the citation came back.`);
  lines.push('', `Read ${b.unit} and ${b.current ?? b.cited}. Does the sentence rely on ${b.cited} as current authority — an owner or a governing decision?`);
  lines.push('- no_change, diagnosis historical: no; it records history, grounds, lineage or a state as of a date, and the citation stays valid;');
  if (retired) lines.push(`- no_change, diagnosis no_defect: yes, and ${b.cited}'s point still holds; retirement alone is not a defect;`);
  if (!b.workingModel && !retired) {
    const tool = b.summaryField
      ? `sams_update compact_summary${b.status ? ' (a citation-only change is not a material status change)' : ''}`
      : `sams_update content_edits${b.status ? ' (a citation-only change is not a material status change)' : ''}, passing the unit's current compact_summary in the same call (with that citation repointed if the summary carries it)`;
    lines.push(`- repaired, diagnosis stale_pointer: yes, and ${b.current} states that point. Repoint that citation to ${b.current} with ${tool}${b.checked ? `; re-check ${b.current} and advance the citation's checked time` : ''}, changing nothing else. Its cascade review ends at this entry;`);
    lines.push('- routed, diagnosis structural: yes, but the sentence needs more than a repoint, such as naming a stable owner instead of a fast-moving chain;');
  }
  if (b.workingModel) lines.push(`- routed, diagnosis stale_pointer: yes, but ${b.unit} is a working model, whose content changes only by supersession;`);
  lines.push('- routed, diagnosis content: yes, and the point itself may be out of date.');
  return lines.join('\n');
}

export interface ReportedBlock { reporter: string; line: string; entry: string; type: string; tokens: number; workingModel: boolean; status: boolean }

export function reportedStaleBlock(b: ReportedBlock): string {
  const lines = [
    `${b.reporter} reported "${b.line}" about ${b.entry} (${b.type}, about ${b.tokens} tokens). Read ${b.entry} and the report's source.`,
    '- no_change, diagnosis no_defect: the entry still holds, or records a state as of a date;',
    '- no_change, diagnosis insufficient_evidence: you read the source and it does not show the entry wrong;',
  ];
  if (!b.workingModel) lines.push(`- repaired, diagnosis stale_pointer: only a citation of a replaced entry is out of date; repoint that citation to the replaced entry's current successor with sams_update content_edits${b.status ? ' (a citation-only change is not a material status change)' : ''}, changing nothing else and passing the entry's current compact_summary in the same call (with that citation repointed if the summary carries it);`);
  else lines.push(`- routed, diagnosis stale_pointer: only a citation is out of date, but ${b.entry} is a working model;`);
  lines.push("- routed, diagnosis content: the claim itself is out of date; name the report's source to your director.");
  return lines.join('\n');
}

export function reportedUnfindableBlock(b: ReportedBlock): string {
  const lines = [
    `${b.reporter} reported "${b.line}" about ${b.entry} (${b.type}). Word search reads the title, content, section, tags and triggers, not the summary.`,
    '- no_change, diagnosis no_defect: that query should not find it;',
  ];
  if (!b.workingModel) lines.push('- repaired, diagnosis matching: its words are missing from the title or tags, or they claim more than it covers; edit the title or tags with sams_update, keeping the existing tags that are true;');
  else lines.push('- repaired, diagnosis matching: add the missing words as tags with sams_update, keeping the existing tags that are true;', '- routed, diagnosis matching: its title needs changing;');
  lines.push('- routed, diagnosis structural: its title and tags already carry the query\'s words, so the miss is search\'s; tell your director.');
  return lines.join('\n');
}

export function itemNotice(item: string, block: string): string {
  return `${ITEM_NOTICE_OPENING}\n\nItem ${item}\n${block}\n\n${ITEM_NOTICE_CLOSING}`;
}

/** §9.4: the suspension notice, in the item notice's place while the harm stop holds. */
export function suspensionNotice(writes: Array<{ entry: string; at: string }>): string {
  const list = writes.map(write => `${write.entry} at ${write.at}`).join('; ');
  return `## Repair offers suspended\n\nSAMS has suspended repair offers in this project: ${writes.length} repairs of offered items in the last 14 days changed more than the narrow repair they were offered for (${list}). Tell your director in your report.`;
}
