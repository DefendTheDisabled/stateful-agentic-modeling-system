/**
 * CP-stm-085: assemble one connected model, choose its representation, then its index.
 * CP-stm-088 r2: the representation follows minimum shares of the held allowance, and sections that must
 * give way shorten their least important entries one at a time (each to its summary line, never dropped).
 */
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, CrossProjectNotification, EmbeddingProvider, InjectionState, HeldSection,
  SessionStartSnapshot, SnapshotRepresentation, SnapshotProfile, InjectionMetadata } from '../types.js';
import { readSnapshotData, isCurrentStartRow, isSessionPerformance, isProfile, newestCreated,
  latestEventOrder, navigation, fullEntry, recentEvents, checkedCitationCues, readRatings,
  readActiveDays, readAgentActivity, limitOrigin, type SnapshotRow } from './snapshot-data.js';
import { validQueryVector, readStartIndexEvidence, rankStartIndex, fitStartIndex } from './start-index.js';
import { measureStateBlock, heldSectionLength, HELD_SECTIONS } from './formatting.js';

export interface SnapshotSelectionInput {
  projectId: string; projectName: string; selectedAt: string; sessionBoundary: string | null;
  modelBudget: number; indexBudget: number; notifications: CrossProjectNotification[];
  roster: ConfiguredRoster; prompt?: string; provider?: EmbeddingProvider;
}

/**
 * CP-stm-088 r2: each section's minimum share of the room the held allowance leaves for sections (the
 * allowance less the opening sentence, wrapper, footer and notifications). Engineering starting points,
 * adjustable in the field review; their order is the priority order for spare room.
 */
export const HELD_SHARES: Readonly<Record<HeldSection, number>> = {
  project: 0.15, limits: 0.30, backbone: 0.15, collaborators: 0.20, pins: 0.10, recent: 0.10,
};
const SHORTENABLE = ['backbone', 'collaborators', 'pins', 'recent'] as const;
type Shortenable = typeof SHORTENABLE[number];
/** Recent changes show up to 25 lines and, when they must give way, keep at least 10 (CP-085's short form). */
export const RECENT_LINES = 25;
export const RECENT_FLOOR = 10;

export interface HeldAllotment { minimum: number; allotted: number }

/**
 * CP-stm-088 r2, in rendered characters. The project's identity and status and the standing decisions are
 * never shortened: they take what they need. Each other section's minimum starts at its share, or at its
 * floor (every entry a summary line; recent changes at 10 lines) when that is larger, and no more than the
 * section needs (never below its floor). When these minimums do not fit in what the never-shortened sections
 * leave, the shortfall comes first out of recent changes (down to their floor), then out of the backbone,
 * collaborators and pins in proportion to their shares, none below its floor. Room left over goes to sections
 * still short, in priority order. `minimum` is the guaranteed amount after these steps (for never-shortened
 * sections, their share of the room).
 */
export function allotHeldSections(
  room: number, need: Record<HeldSection, number>, floor: Record<HeldSection, number>,
): Record<HeldSection, HeldAllotment> {
  const share = HELD_SHARES;
  const space = Math.max(0, room);
  const result = {
    project: { minimum: share.project * space, allotted: need.project },
    limits: { minimum: share.limits * space, allotted: need.limits },
  } as Record<HeldSection, HeldAllotment>;
  const fixedNeed = need.project + need.limits;
  const left = Math.max(0, space - fixedNeed);
  // Start from each share; a section that cannot shrink that far is raised to its floor.
  const minimum = Object.fromEntries(SHORTENABLE.map(key => [key, Math.max(share[key] * space, floor[key])])) as Record<Shortenable, number>;
  // A section needing less than its minimum releases the rest before any section is cut, so a cut never
  // leaves room that spare would then hand to another section above its own share.
  for (const key of SHORTENABLE) minimum[key] = Math.max(Math.min(need[key], minimum[key]), floor[key]);
  let deficit = SHORTENABLE.reduce((sum, key) => sum + minimum[key], 0) - left;
  if (deficit > 0) {
    // Recent changes give way first, down to their floor (a view of the change log, CP-085 B7/B10) ...
    const give = Math.max(0, Math.min(deficit, minimum.recent - floor.recent));
    minimum.recent -= give; deficit -= give;
    // ... then the three model sections in proportion to their shares, none below its floor.
    let active = (['backbone', 'collaborators', 'pins'] as const).filter(key => minimum[key] > floor[key]);
    while (deficit > 1e-9 && active.length) {
      const weight = active.reduce((sum, key) => sum + share[key], 0);
      const cut = (key: Shortenable) => deficit * share[key] / weight;
      const atFloor = active.filter(key => minimum[key] - cut(key) <= floor[key]);
      if (!atFloor.length) { for (const key of active) minimum[key] -= cut(key); deficit = 0; break; }
      for (const key of atFloor) { deficit -= minimum[key] - floor[key]; minimum[key] = floor[key]; }
      active = active.filter(key => !atFloor.includes(key));
    }
  }
  let spare = left - SHORTENABLE.reduce((sum, key) => sum + Math.min(need[key], minimum[key]), 0);
  for (const key of SHORTENABLE) {
    const base = Math.min(need[key], minimum[key]);
    const extra = Math.max(0, Math.min(spare, need[key] - base));
    spare -= extra;
    result[key] = { minimum: minimum[key], allotted: base + extra };
  }
  return result;
}

/** Which entries are shortened to summary lines, and how many recent-change lines are kept. */
interface Choice { backbone: Set<string>; profiles: Set<string>; pins: Set<string>; recent: number }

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
  const ratings = input.indexBudget > 0 || pins.length ? readRatings(db, data.selectedMs) : new Map();
  const days = input.indexBudget > 0 ? readActiveDays(db, data.selectedMs) : [];
  const owners = [...project, ...limits, ...backbone, ...pins];
  const indexEvidence = readStartIndexEvidence(db, data, universe, owners, input.projectName, query, ratings, days);

  // r2: shortening orders, least important first.
  const latest = (row: SnapshotRow) => data.evidence.get(row.id)?.latest ?? -Infinity;
  const backboneCited = backbone.length
    ? readStartIndexEvidence(db, data, backbone, owners, input.projectName, null, new Map(), []).cited : new Map<string, number>();
  const backboneOrder = [...backbone].sort((a, b) => (backboneCited.get(a.entry_id) ?? 0) - (backboneCited.get(b.entry_id) ?? 0) ||
    latest(a) - latest(b) || a.entry_id.localeCompare(b.entry_id)).map(row => row.entry_id);
  const usefulAt = (row: SnapshotRow) => Math.max(-Infinity,
    ...(ratings.get(row.id) ?? []).filter((rating: { score: number }) => rating.score >= 0.4).map((rating: { at: number }) => rating.at));
  const pinKey = (row: SnapshotRow) => Math.max(latest(row), usefulAt(row));
  const pinOrder = [...pins].sort((a, b) => pinKey(a) - pinKey(b) || typePosition(b) - typePosition(a) ||
    a.entry_id.localeCompare(b.entry_id)).map(row => row.entry_id);
  const activity = profileNames.length ? readAgentActivity(db, data.selectedMs) : new Map<string, number>();
  const profileOrder = [...profileNames].sort((a, b) => (activity.get(a) ?? -Infinity) - (activity.get(b) ?? -Infinity) ||
    a.localeCompare(b));

  const typeCounts: InjectionMetadata['current_entries_by_type'] = {};
  // r2 (F20): Session Performance records are counted on their own line, not by kind.
  for (const row of current) if (!isSessionPerformance(row)) typeCounts[row.type] = (typeCounts[row.type] ?? 0) + 1;
  const missing: NonNullable<InjectionMetadata['missing_model_sections']> = [
    ...(!identity ? ['identity' as const] : []), ...(!status ? ['status' as const] : []),
    ...(!limits.length ? ['standing decisions' as const] : []),
  ];
  const evidenceCount = data.rows.filter(row => isSessionPerformance(row) && row.invalid_at === null).length;
  const full = (row: SnapshotRow): SnapshotRepresentation => ({ kind: 'full', entry_id: row.entry_id });
  const summary = (row: SnapshotRow): SnapshotRepresentation => ({ kind: 'summary', entry: navigation(row, data) });
  const lines = recent.events.length;
  const recentFull = Math.min(RECENT_LINES, lines);
  const recentFloor = Math.min(RECENT_FLOOR, lines);

  // Lines cut from recent changes return to the index pool, so the pool and its ranking follow the line count.
  const rankedByLines = new Map<number, { pool: SnapshotRow[]; represented: Set<string>; ranked: ReturnType<typeof rankStartIndex> }>();
  const indexFor = (count: number) => {
    let cached = rankedByLines.get(count);
    if (!cached) {
      const represented = new Set(reserved);
      for (const event of recent.events.slice(0, count)) {
        represented.add(event.entry_id);
        if (event.current_replacement) represented.add(event.current_replacement.entry_id);
      }
      const pool = universe.filter(row => !represented.has(row.entry_id));
      cached = { pool, represented,
        ranked: input.indexBudget === 0 ? { entries: [], matchEnabled: false } : rankStartIndex(pool, data, indexEvidence) };
      rankedByLines.set(count, cached);
    }
    return cached;
  };
  const noIndex = { entries: [], state: 'rendered' as const, omitted: 0, activeCurated: 0, reserved: 0, unserved: 0 };
  // The planner assembles many candidates; a full entry's hashes are computed once per selection.
  const fullEntries = new Map<number, ReturnType<typeof fullEntry>>();
  const cachedFull = (row: SnapshotRow) => { let entry = fullEntries.get(row.id); if (!entry) { entry = fullEntry(row, data); fullEntries.set(row.id, entry); } return entry; };

  /** One candidate representation; with `withIndex` false the index is left empty (the planner measures sections only). */
  const assemble = (choice: Choice, withIndex: boolean, accounts?: InjectionMetadata['held_sections'], overShare = 0): InjectionState => {
    const shownRecent = recent.events.slice(0, choice.recent);
    const { pool, represented: base, ranked } = withIndex ? indexFor(choice.recent)
      : { pool: [] as SnapshotRow[], represented: new Set<string>(), ranked: { entries: [], matchEnabled: false } };
    const represented = new Set(base);
    const fitted = withIndex ? fitStartIndex(ranked.entries, pool.length, input.indexBudget, input.projectName, input.selectedAt) : noIndex;
    const profiles: SnapshotProfile[] = profileNames.map(name => {
      const group = profileGroups.get(name)!;
      return { name, models: rosterModels.get(name) ?? [], representation: choice.profiles.has(name) ? summary(group[0]) : full(group[0]),
        also: group.slice(1).map(row => navigation(row, data)) };
    });
    const plan: SessionStartSnapshot = {
      project: project.map(row => row.entry_id),
      limits: limits.map(row => ({ entry_id: row.entry_id, open_question: row.epistemic_status === 'hypothesis',
        source_checks: cues.get(row.entry_id) ?? [], origin: limitOrigin(row.tags) })),
      backbone: backbone.map(row => choice.backbone.has(row.entry_id) ? summary(row) : full(row)),
      roster_status: input.roster.status, profiles, without_profiles: withoutProfiles,
      session_performance_count: evidenceCount,
      pins: pins.map(row => choice.pins.has(row.entry_id) ? summary(row) : full(row)),
      recent: shownRecent, changed_last_seven_days: recent.sevenDayCount,
      index: fitted.entries, index_state: fitted.state,
    };
    const fullRows = [...project, ...limits, ...backbone.filter(row => !choice.backbone.has(row.entry_id)),
      ...profileNames.filter(name => !choice.profiles.has(name)).map(name => profileGroups.get(name)![0]),
      ...pins.filter(row => !choice.pins.has(row.entry_id))];
    const held = [...new Map(fullRows.map(row => [row.entry_id, row])).values()].map(row => cachedFull(row));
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
        ...(choice.pins.size ? ['standing pins'] : []),
        ...(choice.profiles.size ? ['collaborator profiles'] : []),
        ...(choice.backbone.size ? ['backbone working models'] : []),
      ],
      held_sections: accounts, standing_decisions_over_share: overShare,
      missing_model_sections: missing, current_entries_by_type: typeCounts,
      represented_entry_ids: [...represented], held_entry_ids: held.map(entry => entry.entry_id),
      index_pool_count: pool.length, index_candidate_count: ranked.entries.length,
      index_omitted_count: fitted.omitted, index_active_curated_count: fitted.activeCurated,
      index_reserved_count: fitted.reserved, index_unserved_curated_count: fitted.unserved,
    };
    return { tier_1_content: held, tier_2_content: [], listed_pins: [],
      delta_summary: null, available_state_index: [], top_tags: '', notifications: input.notifications, metadata,
      snapshot: plan };
  };
  const length = (choice: Choice, key: HeldSection) => heldSectionLength(assemble(choice, false), key);
  const lengths = (choice: Choice) =>
    Object.fromEntries(HELD_SECTIONS.map(key => [key, length(choice, key)])) as Record<HeldSection, number>;
  const fullChoice: Choice = { backbone: new Set(), profiles: new Set(), pins: new Set(), recent: recentFull };
  const floorChoice: Choice = { backbone: new Set(backboneOrder), profiles: new Set(profileOrder), pins: new Set(pinOrder),
    recent: recentFloor };
  const need = lengths(fullChoice);
  const floor = lengths(floorChoice);
  const sum = (values: Record<HeldSection, number>) => HELD_SECTIONS.reduce((total, key) => total + values[key], 0);
  // Characters outside the six sections (opening, wrapper, footer, notifications); refined after each render.
  let fixed = measureStateBlock(assemble(fullChoice, false)).modelTokens * 4 - sum(need);

  /** Shorten each section's least important entries, one at a time, until it fits; slack passes down the priority order. */
  const restore = { backbone: 0, collaborators: 0, pins: 0, recent: 0 } as Record<Shortenable, number>;
  const shorten = (allot: Record<HeldSection, HeldAllotment>): Choice => {
    const choice: Choice = { backbone: new Set(), profiles: new Set(), pins: new Set(), recent: recentFull };
    const steps: Record<Shortenable, () => boolean> = {
      backbone: () => { const next = backboneOrder.find(id => !choice.backbone.has(id)); if (!next) return false; choice.backbone.add(next); return true; },
      collaborators: () => { const next = profileOrder.find(name => !choice.profiles.has(name)); if (!next) return false; choice.profiles.add(next); return true; },
      pins: () => { const next = pinOrder.find(id => !choice.pins.has(id)); if (!next) return false; choice.pins.add(next); return true; },
      recent: () => { if (choice.recent <= recentFloor) return false; choice.recent--; return true; },
    };
    let carry = 0;
    for (const key of SHORTENABLE) {
      const available = allot[key].allotted + carry;
      let size = length(choice, key);
      restore[key] = 0;
      while (size > available && steps[key]()) { const before = size; size = length(choice, key); restore[key] = before - size; }
      carry = Math.max(0, available - size);
    }
    return choice;
  };

  let chosen: InjectionState | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const allot = allotHeldSections(input.modelBudget * 4 - fixed, need, floor);
    const choice = shorten(allot);
    const used = lengths(choice);
    const accounts = HELD_SECTIONS.map(key => ({
      section: key, share: HELD_SHARES[key], minimum: allot[key].minimum / 4, allotted: allot[key].allotted / 4,
      need: need[key] / 4, floor: floor[key] / 4, used: used[key] / 4,
      entries: { project: project.length, limits: limits.length, backbone: backbone.length, collaborators: profileNames.length,
        pins: pins.length, recent: recentFull }[key],
      shortened: { project: 0, limits: 0, backbone: choice.backbone.size, collaborators: choice.profiles.size,
        pins: choice.pins.size, recent: recentFull - choice.recent }[key],
      next_restore: key === 'project' || key === 'limits' ? 0 : restore[key] / 4,
    }));
    const overShare = limits.length ? Math.max(0, (used.limits - allot.limits.minimum) / 4) : 0;
    const state = assemble(choice, true, accounts, overShare);
    const measured = measureStateBlock(state);
    state.metadata.tokens_used = measured.block.length / 4;
    state.metadata.tokens_remaining = input.modelBudget - state.metadata.tokens_used;
    state.metadata.held_model_tokens = measured.modelTokens;
    state.metadata.held_model_overage = Math.max(0, measured.modelTokens - input.modelBudget);
    state.metadata.index_tokens = measured.indexTokens;
    chosen = state;
    const fixedNow = measured.modelTokens * 4 - sum(used);
    // The footer grows with what it reports; plan again with the larger fixed text if that pushed the block over.
    if (measured.modelTokens <= input.modelBudget || fixedNow <= fixed) break;
    fixed = fixedNow;
  }
  return chosen!;
}
