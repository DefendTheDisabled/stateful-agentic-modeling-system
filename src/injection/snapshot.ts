/** CP-stm-085: assemble one connected model, choose its representation, then its index. */
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, CrossProjectNotification, EmbeddingProvider, InjectionState,
  SessionStartSnapshot, SnapshotRepresentation, SnapshotProfile, InjectionMetadata } from '../types.js';
import { readSnapshotData, isCurrentStartRow, isSessionPerformance, isProfile, newestCreated,
  latestEventOrder, navigation, fullEntry, recentEvents, checkedCitationCues, readRatings,
  readActiveDays, limitOrigin, parseCheckedCitations, type SnapshotRow } from './snapshot-data.js';
import { validQueryVector, readStartIndexEvidence, rankStartIndex, fitStartIndex } from './start-index.js';
import { displayEntryId, measureStateBlock } from './formatting.js';

export interface SnapshotSelectionInput {
  projectId: string; projectName: string; selectedAt: string; sessionBoundary: string | null;
  modelBudget: number; indexBudget: number; notifications: CrossProjectNotification[];
  roster: ConfiguredRoster; prompt?: string; provider?: EmbeddingProvider;
}

export async function composeSessionStart(db: Database, input: SnapshotSelectionInput): Promise<InjectionState> {
  const data = readSnapshotData(db, input.selectedAt);
  const current = data.rows.filter(isCurrentStartRow);
  const names = input.roster.status === 'known' ? new Set(input.roster.agents.map(agent => agent.name)) : null;
  const profileVisible = (row: SnapshotRow) => !isProfile(row) || names === null ||
    (row.subject_id !== null && names.has(row.subject_id));
  const eligible = current.filter(row => !isSessionPerformance(row) && profileVisible(row));
  const singleton = (section: string) => current.filter(row => row.type === 'project_state' && row.section === section)
    .sort(newestCreated)[0];
  const identity = singleton('project-identity');
  const status = singleton('project-status');
  const project = [identity, status].filter((row): row is SnapshotRow => !!row);
  const orderedLimits = current.filter(row => row.type === 'constraint' && row.section === 'standing-decisions')
    .sort((a, b) => -newestCreated(a, b));
  const limits = [...orderedLimits.filter(row => row.epistemic_status !== 'hypothesis'),
    ...orderedLimits.filter(row => row.epistemic_status === 'hypothesis')];
  const cues = checkedCitationCues(db, data, limits, input.projectName);
  const profileGroups = new Map<string, SnapshotRow[]>();
  for (const row of current.filter(row => isProfile(row) && profileVisible(row))) {
    const name = row.subject_id ?? `Profile without an agent subject (${row.entry_id})`;
    const group = profileGroups.get(name) ?? [];
    group.push(row); profileGroups.set(name, group);
  }
  for (const group of profileGroups.values()) group.sort(newestCreated);
  const rosterModels = new Map(input.roster.status === 'known'
    ? input.roster.agents.map(agent => [agent.name, agent.models] as const) : []);
  const profileNames = [...profileGroups.keys()].sort();
  const withoutProfiles = input.roster.status === 'known'
    ? input.roster.agents.filter(agent => !profileGroups.has(agent.name)).map(agent => ({ ...agent, models: [...agent.models] })) : [];
  const reserved = new Set([...project, ...limits, ...[...profileGroups.values()].flat()].map(row => row.entry_id));
  const backbone = eligible.filter(row => row.type === 'working_model' && row.injection_priority === 'ALWAYS_LOADED' &&
    !reserved.has(row.entry_id)).sort((a, b) => latestEventOrder(data, a, b));
  for (const row of backbone) reserved.add(row.entry_id);
  const pinTypeOrder = ['constraint', 'decision', 'guide', 'todo', 'observation'];
  const typePosition = (row: SnapshotRow) => {
    const position = pinTypeOrder.indexOf(row.type); return position < 0 ? pinTypeOrder.length : position;
  };
  const pins = eligible.filter(row => row.injection_priority === 'ALWAYS_LOADED' && !reserved.has(row.entry_id))
    .sort((a, b) => typePosition(a) - typePosition(b) || latestEventOrder(data, a, b));
  for (const row of pins) reserved.add(row.entry_id);
  const recent = recentEvents(db, data, profileVisible);
  const universe = eligible.filter(row => !reserved.has(row.entry_id));
  let query: Float32Array | null = null;
  if (input.indexBudget > 0 && universe.length && input.prompt?.trim() && input.provider) {
    try { query = validQueryVector(await input.provider.embedQuery(input.prompt)); }
    catch { /* Embedding failure disables only the match head. */ }
  }
  const ratings = input.indexBudget > 0 ? readRatings(db, data.selectedMs) : new Map();
  const days = input.indexBudget > 0 ? readActiveDays(db, data.selectedMs) : [];
  // CP-stm-088 A1: a standing decision restates the binding content of the sources it cites with a checked time,
  // so those source citations are not index evidence. Its other ID mentions, and every citation by identity,
  // status, backbone or pins, are references whose index line adds the cited entry's content.
  const restated = new Map(limits.map(row => [row.entry_id, new Set(parseCheckedCitations(row.content)
    .map(citation => displayEntryId(citation.address, input.projectName)))]));
  const indexEvidence = readStartIndexEvidence(db, data, universe, [...project, ...limits, ...backbone, ...pins],
    input.projectName, query, ratings, days, restated);
  const typeCounts: InjectionMetadata['current_entries_by_type'] = {};
  for (const row of current) typeCounts[row.type] = (typeCounts[row.type] ?? 0) + 1;
  const missing: NonNullable<InjectionMetadata['missing_model_sections']> = [
    ...(!identity ? ['identity' as const] : []), ...(!status ? ['status' as const] : []),
    ...(!limits.length ? ['standing decisions' as const] : []),
  ];
  const evidenceCount = data.rows.filter(row => isSessionPerformance(row) && row.invalid_at === null).length;
  const full = (row: SnapshotRow): SnapshotRepresentation => ({ kind: 'full', entry_id: row.entry_id });
  const summary = (row: SnapshotRow): SnapshotRepresentation => ({ kind: 'summary', entry: navigation(row, data) });
  // Only the 25→10 event reduction changes the index pool; subsequent yields change view,
  // not representation membership/citation owners. All evidence is read once above.
  const rankedByRecentLimit = new Map<number, ReturnType<typeof rankStartIndex>>();
  let chosen: InjectionState | null = null;
  for (let step = 0; step <= 4; step++) {
    const shownRecent = recent.events.slice(0, step >= 1 ? 10 : 25);
    const represented = new Set(reserved);
    for (const event of shownRecent) {
      represented.add(event.entry_id);
      if (event.current_replacement) represented.add(event.current_replacement.entry_id);
    }
    const pool = universe.filter(row => !represented.has(row.entry_id));
    const recentLimit = step >= 1 ? 10 : 25;
    let ranked = rankedByRecentLimit.get(recentLimit);
    if (!ranked) {
      ranked = input.indexBudget === 0 ? { entries: [], matchEnabled: false } : rankStartIndex(pool, data, indexEvidence);
      rankedByRecentLimit.set(recentLimit, ranked);
    }
    const fitted = fitStartIndex(ranked.entries, pool.length, input.indexBudget, input.projectName, input.selectedAt);
    const profiles: SnapshotProfile[] = profileNames.map(name => {
      const group = profileGroups.get(name)!;
      return { name, models: rosterModels.get(name) ?? [], representation: step >= 3 ? summary(group[0]) : full(group[0]),
        also: group.slice(1).map(row => navigation(row, data)) };
    });
    const plan: SessionStartSnapshot = {
      project: project.map(row => row.entry_id),
      limits: limits.map(row => ({ entry_id: row.entry_id, open_question: row.epistemic_status === 'hypothesis',
        source_checks: cues.get(row.entry_id) ?? [], origin: limitOrigin(row.tags) })),
      backbone: backbone.map(row => step >= 4 ? summary(row) : full(row)),
      roster_status: input.roster.status, profiles, without_profiles: withoutProfiles,
      session_performance_count: evidenceCount,
      pins: pins.map(row => step >= 2 ? summary(row) : full(row)),
      recent: shownRecent, changed_last_seven_days: recent.sevenDayCount,
      index: fitted.entries, index_state: fitted.state,
    };
    const fullRows = [...project, ...limits, ...(step < 4 ? backbone : []),
      ...(step < 3 ? profileNames.map(name => profileGroups.get(name)![0]) : []), ...(step < 2 ? pins : [])];
    const held = [...new Map(fullRows.map(row => [row.entry_id, row])).values()].map(row => fullEntry(row, data));
    for (const entry of fitted.entries) represented.add(entry.entry_id);
    const metadata: InjectionMetadata = {
      project_id: input.projectId, project_name: input.projectName, selected_at: input.selectedAt,
      status_entry_id: status?.entry_id ?? null, selection_max_tokens: input.modelBudget,
      tokens_used: 0, tokens_remaining: input.modelBudget,
      tier_1_entries: held.length, tier_2_entries: 0, entries_available: fitted.omitted,
      session_boundary: input.sessionBoundary,
      cold_start: held.length === 0 && backbone.length === 0 && pins.length === 0 && profiles.length === 0 &&
        withoutProfiles.length === 0 && evidenceCount === 0 && shownRecent.length === 0 && fitted.entries.length === 0 &&
        input.notifications.length === 0,
      scoring_mode: indexEvidence.queryEvaluated ? 'query_aware' : 'base', cold_start_scenario: null,
      match_list_enabled: ranked.matchEnabled,
      held_model_token_budget: input.modelBudget, index_token_budget: input.indexBudget,
      yielded_sections: [
        ...(step >= 2 && pins.length ? ['standing pins'] : []),
        ...(step >= 3 && profiles.length ? ['collaborator profiles'] : []),
        ...(step >= 4 && backbone.length ? ['backbone working models'] : []),
      ],
      missing_model_sections: missing, current_entries_by_type: typeCounts,
      represented_entry_ids: [...represented], held_entry_ids: held.map(entry => entry.entry_id),
      index_pool_count: pool.length, index_candidate_count: ranked.entries.length,
      index_omitted_count: fitted.omitted, index_active_curated_count: fitted.activeCurated,
      index_reserved_count: fitted.reserved, index_unserved_curated_count: fitted.unserved,
    };
    const state: InjectionState = { tier_1_content: held, tier_2_content: [], listed_pins: [],
      delta_summary: null, available_state_index: [], top_tags: '', notifications: input.notifications, metadata,
      snapshot: plan };
    const measured = measureStateBlock(state);
    metadata.tokens_used = measured.block.length / 4;
    metadata.tokens_remaining = input.modelBudget - metadata.tokens_used;
    metadata.held_model_tokens = measured.modelTokens;
    metadata.held_model_overage = Math.max(0, measured.modelTokens - input.modelBudget);
    metadata.index_tokens = measured.indexTokens;
    chosen = state;
    if (measured.modelTokens <= input.modelBudget) break;
  }
  return chosen!;
}
