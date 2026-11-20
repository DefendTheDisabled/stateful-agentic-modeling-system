/**
 * CP-stm-085: assemble one connected model, choose its representation, then its index.
 * CP-stm-088 r2: the representation follows minimum shares of the held allowance, and sections that must
 * give way shorten their least important entries one at a time (each to its summary line, never dropped).
 */
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, CrossProjectNotification, EmbeddingProvider, InjectionState, HeldSection,
  SessionStartSnapshot, SnapshotRepresentation, SnapshotProfile, InjectionMetadata } from '../types.js';
import { readSnapshotData, isCurrentStartRow, isSessionPerformance, isProfile, newestCreated,
  latestEventOrder, navigation, fullEntry, recentEvents, checkedCitationCues, readRatings, readCarriedRatings, suspendDisputed,
  readActiveDays, readAgentActivity, limitOrigin, limitReach, triggerPhrases, type SnapshotRow } from './snapshot-data.js';
import { ratingCarryEnabled } from '../constants.js';
import { validQueryVector, readStartIndexEvidence, rankStartIndex, fitStartIndex, startIndexCapacity, curatedPrefix,
  selectTaskBlock, namedOpeningEntries, readHopEvidence, hopCandidates, appendHop, type TaskBlock, type HopEvidence,
  type FittedStartIndex } from './start-index.js';
import { samsDebug } from '../core/debug.js';
import { measureStateBlock, heldSectionLength, heldCitations, citedNumbers, HELD_SECTIONS } from './formatting.js';
import { findReplacement, findReplacements } from '../core/replacement.js';
import { hasTriggerMatch } from '../read/search.js';
import { ownProjectForms, resolveOwnNumbers } from '../core/citations.js';
import type { CitedCurrency, SnapshotCurrency } from '../types.js';
import { queryVector, type QueryVectorResult } from '../embedding/query.js';
import { startEmbeddingNotice, semanticUnavailableFor } from '../embedding/visibility.js';
import { recordQueryEmbeddingMiss } from '../core/embedding-operational-log.js';
import type { VectorSpace } from '../embedding/vector-space.js';
import { requestSpaceId } from '../embedding/space-readers.js';
import { defaultReaderSpaceResolver } from '../embedding/space-query.js';
import { activeReadSpace, type ReaderSpaceResolver } from '../embedding/space-readers.js';
import { selectCollaborators } from './collaborators.js';
import { keyOf } from '../core/agent-key.js';
import { displayEntryId } from './formatting.js';
import type { ModelPredecessors } from '../plugin/config.js';

export interface SnapshotSelectionInput {
  projectId: string; projectName: string; selectedAt: string; sessionBoundary: string | null;
  modelBudget: number; indexBudget: number; notifications: CrossProjectNotification[];
  roster: ConfiguredRoster; prompt?: string; provider?: EmbeddingProvider;
  /** CP-stm-108: test seam for the active space's query provider (production: providerForSpace on `provider`). */
  spaceResolver?: ReaderSpaceResolver;
  /** CP-stm-126 C5: the resolved `model_predecessors` setting (pipeline.ts threads it; absent means none declared). */
  modelPredecessors?: ModelPredecessors;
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
  // A section's cheapest whole form: all summary lines, unless its full form is shorter (short bodies, long summaries).
  const lower = Object.fromEntries(SHORTENABLE.map(key => [key, Math.min(floor[key], need[key])])) as Record<Shortenable, number>;
  // Start from each share, no more than the section needs and no less than its cheapest form. A section needing
  // less than its share releases the rest before any section is cut, so a cut never leaves room that spare would
  // then hand to another section above its own share.
  const minimum = Object.fromEntries(SHORTENABLE.map(key =>
    [key, Math.max(Math.min(need[key], share[key] * space), lower[key])])) as Record<Shortenable, number>;
  let deficit = SHORTENABLE.reduce((sum, key) => sum + minimum[key], 0) - left;
  if (deficit > 0) {
    // Recent changes give way first, down to their floor (a view of the change log, CP-085 B7/B10) ...
    const give = Math.max(0, Math.min(deficit, minimum.recent - lower.recent));
    minimum.recent -= give; deficit -= give;
    // ... then the three model sections in proportion to their shares, none below its floor.
    let active = (['backbone', 'collaborators', 'pins'] as const).filter(key => minimum[key] > lower[key]);
    while (deficit > 1e-9 && active.length) {
      const weight = active.reduce((sum, key) => sum + share[key], 0);
      const cut = (key: Shortenable) => deficit * share[key] / weight;
      const atFloor = active.filter(key => minimum[key] - cut(key) <= lower[key]);
      if (!atFloor.length) { for (const key of active) minimum[key] -= cut(key); deficit = 0; break; }
      for (const key of atFloor) { deficit -= minimum[key] - lower[key]; minimum[key] = lower[key]; }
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

/**
 * CP-stm-100 §3.1: the currency at selection of every own-project number the held candidates' text can cite (a
 * superset of what any representation renders), from one batched resolution; a failure leaves nothing marked.
 */
export function resolveHeldCurrency(
  db: Database, data: ReturnType<typeof readSnapshotData>, texts: Iterable<string | null | undefined>,
  projectName: string, uuid: string | null,
): SnapshotCurrency {
  try {
    const numbers = new Set<string>();
    for (const text of texts) if (text) for (const number of citedNumbers(text, projectName, uuid)) numbers.add(number);
    const list = [...numbers];
    // Each number resolves as resolveEntryIds resolves its canonical address, in one query (resolveOwnNumbers); the
    // snapshot's own row (every active-type row, keyed by stored ID) then carries its replacement memo.
    const forms = ownProjectForms(db);
    const resolved = resolveOwnNumbers(db, { ...forms, name: forms.name || projectName, canonical: forms.canonical || projectName }, list);
    const rows = list.map(number => { const hit = resolved.get(number); return hit ? data.byId.get(hit.entry_id) : undefined; });
    // One pass over the replacement chains: old versions of one long chain share its walk (findReplacements).
    const pending = rows.filter((row): row is SnapshotRow => !!row && row.invalid_at !== null && !data.evidence.get(row.id)!.replacement);
    const routes = pending.length ? findReplacements(db, pending.map(row => row.id)) : new Map();
    for (const row of pending) data.evidence.get(row.id)!.replacement = routes.get(row.id)!;
    const states: Record<string, CitedCurrency> = {};
    list.forEach((number, i) => {
      const row = rows[i];
      if (!row) { states[number] = { state: 'not_found', current_successor: null }; return; }
      if (row.invalid_at === null) {
        states[number] = { state: row.epistemic_status === 'eliminated' ? 'ruled_out' : row.injection_priority === 'ARCHIVE' ? 'record' : 'current',
          current_successor: null };
        return;
      }
      const evidence = data.evidence.get(row.id)!;
      const route = evidence.replacement ??= findReplacement(db, row.id);
      states[number] = !route.immediate ? { state: 'retired', current_successor: null }
        : !route.current ? { state: 'replaced', current_successor: null }
        : { state: route.immediate.via === 'merge' ? 'merged' : 'superseded', current_successor: route.current };
    });
    return { checked: true, uuid, states };
  } catch {
    return { checked: false, uuid, states: {} };
  }
}

export async function composeSessionStart(db: Database, input: SnapshotSelectionInput): Promise<InjectionState> {
  const data = readSnapshotData(db, input.selectedAt);
  const current = data.rows.filter(isCurrentStartRow);
  // CP-stm-126 §7.6: visibility is computed once, before recentEvents. A Performance Patterns entry is visible when it
  // is the per-model profile of an enabled pair or of a shown predecessor; old blended profiles and every profile
  // under an unknown roster are not: out of eligibility, the index universe and recent changes.
  const collaborators = selectCollaborators({ db, data, current, roster: input.roster,
    predecessors: input.modelPredecessors ?? {}, displayId: id => displayEntryId(id, input.projectName) });
  const profileVisible = (row: SnapshotRow) => !isProfile(row) || collaborators.visible(row);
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
  // CP-stm-126: the shortenable Collaborators units are written profiles of enabled pairs, keyed by pair (session 4
  // answer 1). Cards, predecessor lines and not-yet-assessed lines are fixed section text (1(a)); every roster agent
  // heads its own cards, so no separate "without a profile" list remains.
  const profileGroups = collaborators.pairGroups;
  const profileNames = [...profileGroups.keys()].sort();
  const withoutProfiles: Array<{ name: string; models: string[] }> = [];
  const reserved = new Set([...project, ...limits, ...collaborators.reservedRows].map(row => row.entry_id));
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
  // CP-stm-100: the project's UUID form is cited too; one resolution serves every representation the planner tries.
  let uuid: string | null = null;
  try { uuid = db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_uuid'").get()?.value ?? null; }
  catch { uuid = null; }
  // CP-stm-118 §2.2: a scoped limit with trigger phrases is represented by a pointer line unless the opening message
  // names it. Pointers stay reserved (out of the index pool and endorsement) but are not held: no body, no delivery row.
  const scopedLimits = limits.filter(row => row.epistemic_status !== 'hypothesis' && limitReach(row.tags) === 'scoped' &&
    triggerPhrases(row.triggers).length > 0);
  const named = scopedLimits.length ? namedOpeningEntries(db, data, input.prompt, input.projectName, uuid) : new Set<string>();
  // ... or one of its triggers, by search's own case-insensitive matcher (shared, not duplicated).
  const promoted = new Set(scopedLimits.filter(row => named.has(row.entry_id) ||
    (!!input.prompt && hasTriggerMatch(row.triggers, input.prompt))).map(row => row.entry_id));
  const pointerLimits = new Set(scopedLimits.filter(row => !promoted.has(row.entry_id)).map(row => row.entry_id));
  const fullLimits = limits.filter(row => !pointerLimits.has(row.entry_id));
  // Full limits oldest first (promoted ones included), then the pointer lines oldest first, then open questions.
  const limitOrder = [...fullLimits.filter(row => row.epistemic_status !== 'hypothesis'),
    ...limits.filter(row => pointerLimits.has(row.entry_id)), ...fullLimits.filter(row => row.epistemic_status === 'hypothesis')];
  // 1(c): predecessor profile summaries are held units for currency cues too.
  const heldCandidates = [...project, ...limits, ...backbone, ...pins, ...[...profileGroups.values()].map(group => group[0]),
    ...collaborators.predecessorRows];
  const currency = resolveHeldCurrency(db, data, [
    ...heldCandidates.flatMap(row => [row.title, row.content, row.compact_summary]),
    ...recent.events.flatMap(event => [event.title, event.compact_summary, event.current_replacement?.title, event.current_replacement?.compact_summary]),
  ], input.projectName, uuid);
  const statusTokens = status ? Math.ceil(status.content.length / 4) : undefined;
  const universe = eligible.filter(row => !reserved.has(row.entry_id));
  let query: Float32Array | null = null;
  let querySpace: VectorSpace | null = null;
  let queryAttempt: QueryVectorResult | null = null;
  // CP-stm-108 B2: own project only, so the request space is the state consumer's active space. The 8B embeds the
  // opening through its own realm (stream A's foreground patience); a miss or outage leaves no match lane, disclosed as
  // today's (CP 2.7); there is no nomic retry at start. Nomic: today's call exactly.
  const startSpace = activeReadSpace(db, 'state');
  if (input.indexBudget > 0 && universe.length && input.prompt?.trim() && input.provider) {
    const known = semanticUnavailableFor(input.provider), started = Date.now();
    try {
      const id = requestSpaceId(startSpace);
      if (id) {
        const served = (input.spaceResolver ?? defaultReaderSpaceResolver(input.provider))(id);
        queryAttempt = served.provider ? await queryVector(served.provider, input.prompt, 'start')
          : { vector: null, space: null, meaning_skipped: { reason: served.reason } };
      } else queryAttempt = await queryVector(input.provider, input.prompt, 'start');
      query = validQueryVector(queryAttempt.vector); querySpace = queryAttempt.space;
    }
    catch {
      queryAttempt = { vector: null, space: null, ...(known ? { semantic_unavailable: known }
        : { meaning_skipped: { reason: 'query_embedding_missed' as const, detail: 'refused' as const } }) };
      if (!known) recordQueryEmbeddingMiss('start', 'refused', Math.max(0, Date.now() - started));
    }
  }
  // CP-stm-090 B-C2 as calibrated by CP-stm-102 C-3: carried ratings feed the rated-useful list only, within their life;
  // leases and pin order read own ratings; a current disputed entry has none counted.
  const days = input.indexBudget > 0 ? readActiveDays(db, data.selectedMs) : [];
  const carryOut: { mentionsUnobserved?: boolean } = {};
  const ratings = input.indexBudget > 0 || pins.length
    ? suspendDisputed(input.indexBudget > 0 && ratingCarryEnabled() ? readCarriedRatings(db, data, days, carryOut)
      : readRatings(db, data.selectedMs), data.rows) : new Map();
  const owners = [...project, ...limits, ...backbone, ...pins];
  const indexEvidence = readStartIndexEvidence(db, data, universe, owners, input.projectName, query, ratings, days, querySpace,
    startSpace === 'nomic' ? undefined : startSpace);
  const startFailure = queryAttempt?.meaning_skipped ?? queryAttempt?.semantic_unavailable ?? indexEvidence.meaning_skipped;
  const coverage = indexEvidence.meaningCoverage;
  const partialCoverage = coverage && coverage.total > 0 && (coverage.total - coverage.covered) / coverage.total >= 0.1;
  const embeddingNotice = !queryAttempt ? undefined : indexEvidence.queryEvaluated
    ? partialCoverage ? startEmbeddingNotice(input.selectedAt, input.provider ?? null, coverage) : undefined
    : startFailure ? startEmbeddingNotice(input.selectedAt, input.provider ?? null, startFailure) : undefined;

  // r2: shortening orders, least important first.
  const latest = (row: SnapshotRow) => data.evidence.get(row.id)?.latest ?? -Infinity;
  const backboneCited = backbone.length
    ? readStartIndexEvidence(db, data, backbone, owners, input.projectName, null, new Map(), []).cited : new Map<string, number>();
  const backboneOrder = [...backbone].sort((a, b) => (backboneCited.get(a.entry_id) ?? 0) - (backboneCited.get(b.entry_id) ?? 0) ||
    latest(a) - latest(b) || a.entry_id.localeCompare(b.entry_id)).map(row => row.entry_id);
  const usefulAt = (row: SnapshotRow) => Math.max(-Infinity,
    ...(ratings.get(row.id) ?? []).filter((rating: { score: number; carried?: true }) => rating.score >= 0.4 && !rating.carried)
      .map((rating: { at: number }) => rating.at));
  const pinKey = (row: SnapshotRow) => Math.max(latest(row), usefulAt(row));
  const pinOrder = [...pins].sort((a, b) => pinKey(a) - pinKey(b) || typePosition(b) - typePosition(a) ||
    a.entry_id.localeCompare(b.entry_id)).map(row => row.entry_id);
  // CP-stm-126 §7.3 (session 4 answer 2): written pair profiles shorten least recently assessed first, then by the
  // pair's agent activity in this project (any roster ID that maps to its agent), then by key.
  const activity = profileNames.length ? readAgentActivity(db, data.selectedMs) : new Map<string, number>();
  const pairActivity = (pair: string) => {
    const agent = pair.slice(0, pair.indexOf(':'));
    let latest = -Infinity;
    for (const [id, at] of activity) if (keyOf(id) === agent && at > latest) latest = at;
    return latest;
  };
  const assessed = (pair: string) => collaborators.lastAssessed.get(pair) ?? -Infinity;
  const profileOrder = [...profileNames].sort((a, b) => assessed(a) - assessed(b) || pairActivity(a) - pairActivity(b) ||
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
  // CP-stm-117 C1: the hop's citations and their currency are read once per selection, when a named block first has
  // current endpoints; every representation then filters them (null: the read failed, and no start gets a hop).
  let hopEvidence: HopEvidence | null | undefined;
  const hopFor = (endpoints: string[]): HopEvidence | null => {
    if (hopEvidence === undefined) {
      try { hopEvidence = readHopEvidence(db, data, input.projectName, uuid, endpoints); }
      catch (error) {
        hopEvidence = null;
        samsDebug.warn('injection', 'Cited-entry hop skipped; the named block is kept', {
          error: error instanceof Error ? error.message : String(error) });
      }
    }
    return hopEvidence;
  };

  /** One candidate representation; with `withIndex` false the index is left empty (the planner measures sections only). */
  const assemble = (choice: Choice, withIndex: boolean, accounts?: InjectionMetadata['held_sections'], overShare = 0): InjectionState => {
    const shownRecent = recent.events.slice(0, choice.recent);
    const { pool, represented: base, ranked } = withIndex ? indexFor(choice.recent)
      : { pool: [] as SnapshotRow[], represented: new Set<string>(), ranked: { entries: [], matchEnabled: false } };
    const represented = new Set(base);
    const fullRows = [...project, ...fullLimits, ...backbone.filter(row => !choice.backbone.has(row.entry_id)),
      ...profileNames.filter(name => !choice.profiles.has(name)).map(name => profileGroups.get(name)![0]),
      ...pins.filter(row => !choice.pins.has(row.entry_id))];
    const held = [...new Map(fullRows.map(row => [row.entry_id, row])).values()].map(row => cachedFull(row));
    // CP-stm-100 §4.2: curated prefix first (unchanged), then the task block, then the fused fill of what is left.
    let task: TaskBlock = { state: 'none', lines: [], chars: 0, rendered: [], named: 0, endpoints: [] };
    const poolIds = new Set(pool.map(row => row.entry_id));
    const taken = (block: TaskBlock) => block.state === 'rendered'
      ? { chars: block.chars, ids: new Set(block.rendered.filter(id => poolIds.has(id))) } : undefined;
    // CP-stm-117 C1: the fill a start without the hop would get (TN), when the hop needed it and added no line.
    let unhopped: FittedStartIndex | null = null;
    if (withIndex) {
      const capacity = startIndexCapacity(pool.length, input.indexBudget);
      const prefix = input.indexBudget === 0 ? [] : curatedPrefix(ranked.entries, capacity, input.projectName, input.selectedAt).entries;
      const summaryShown = new Set([...backbone.filter(row => choice.backbone.has(row.entry_id)),
        ...profileNames.filter(name => choice.profiles.has(name)).map(name => profileGroups.get(name)![0]),
        ...collaborators.predecessorRows,
        ...pins.filter(row => choice.pins.has(row.entry_id))].map(row => row.entry_id).concat([...pointerLimits]));
      const recentShown = new Set(shownRecent.flatMap(event => [event.entry_id, ...(event.current_replacement ? [event.current_replacement.entry_id] : [])]));
      const heldFull = new Set(held.map(entry => entry.entry_id));
      const curated = new Set(prefix.map(entry => entry.entry_id));
      task = selectTaskBlock({ db, data, project: input.projectName, uuid, opening: input.prompt, budget: input.indexBudget, capacity,
        poolIds, heldFull, summaryShown, recentShown, curated });
      // CP-stm-117 C1: after the unchanged named block, entries cited by named entries this representation does not show
      // in full, excluding everything the start without the hop (TN) already shows, its ambient index included.
      const evidence = task.state === 'rendered' && task.endpoints.length ? hopFor(task.endpoints) : null;
      if (evidence) {
        const shown = new Set([...summaryShown, ...recentShown, ...curated, ...task.rendered]);
        const candidates = hopCandidates(evidence, heldFull, poolIds, shown);
        if (candidates.length) {
          unhopped = fitStartIndex(ranked.entries, pool.length, input.indexBudget, input.projectName, input.selectedAt, taken(task));
          const listed = new Set(unhopped.entries.map(entry => entry.entry_id));
          const hopped = appendHop(task, candidates.filter(candidate => !listed.has(candidate.target)), data, input.projectName, capacity);
          if (hopped !== task) { task = hopped; unhopped = null; }
        }
      }
    }
    const fitted = withIndex ? unhopped ?? fitStartIndex(ranked.entries, pool.length, input.indexBudget, input.projectName,
      input.selectedAt, taken(task)) : noIndex;
    const profiles: SnapshotProfile[] = profileNames.map(name => {
      const group = profileGroups.get(name)!;
      return { name, models: [], representation: choice.profiles.has(name) ? summary(group[0]) : full(group[0]),
        also: group.slice(1).map(row => navigation(row, data)) };
    });
    const plan: SessionStartSnapshot = {
      ...(task.state === 'rendered' ? { task: { lines: task.lines } } : {}),
      currency,
      project: project.map(row => row.entry_id),
      limits: limitOrder.map(row => pointerLimits.has(row.entry_id)
        ? { entry_id: row.entry_id, open_question: false, source_checks: [], origin: limitOrigin(row.tags),
          pointer: { title: row.title, triggers: triggerPhrases(row.triggers), confidence: row.confidence, epistemic_status: row.epistemic_status } }
        : { entry_id: row.entry_id, open_question: row.epistemic_status === 'hypothesis',
          source_checks: cues.get(row.entry_id) ?? [], origin: limitOrigin(row.tags), ...(promoted.has(row.entry_id) ? { promoted: true as const } : {}) }),
      backbone: backbone.map(row => choice.backbone.has(row.entry_id) ? summary(row) : full(row)),
      roster_status: input.roster.status, profiles, without_profiles: withoutProfiles,
      collaborators: collaborators.section,
      session_performance_count: evidenceCount,
      pins: pins.map(row => choice.pins.has(row.entry_id) ? summary(row) : full(row)),
      recent: shownRecent, changed_last_seven_days: recent.sevenDayCount,
      index: fitted.entries, index_state: fitted.state,
    };
    for (const entry of fitted.entries) represented.add(entry.entry_id);
    for (const id of task.rendered) represented.add(id);
    const metadata: InjectionMetadata = {
      project_id: input.projectId, project_name: input.projectName, selected_at: input.selectedAt,
      status_entry_id: status?.entry_id ?? null, selection_max_tokens: input.modelBudget,
      tokens_used: 0, tokens_remaining: input.modelBudget,
      tier_1_entries: held.length, tier_2_entries: 0, entries_available: fitted.omitted,
      session_boundary: input.sessionBoundary,
      cold_start: held.length === 0 && limits.length === 0 && backbone.length === 0 && pins.length === 0 && profiles.length === 0 &&
        withoutProfiles.length === 0 && !collaborators.section.headings.length && !collaborators.section.unknown_roster?.length
        && evidenceCount === 0 && shownRecent.length === 0 && fitted.entries.length === 0 &&
        input.notifications.length === 0 && task.state !== 'rendered',
      scoring_mode: indexEvidence.queryEvaluated ? 'query_aware' : 'base', cold_start_scenario: null,
      match_list_enabled: ranked.matchEnabled,
      ...(embeddingNotice ? { embedding_notice: embeddingNotice } : {}),
      held_model_token_budget: input.modelBudget, index_token_budget: input.indexBudget,
      yielded_sections: [
        ...(choice.pins.size ? ['standing pins'] : []),
        ...(choice.profiles.size ? ['collaborator profiles'] : []),
        ...(choice.backbone.size ? ['backbone working models'] : []),
      ],
      held_sections: accounts, standing_decisions_over_share: overShare,
      ...(pointerLimits.size ? { limit_pointer_count: pointerLimits.size } : {}),
      ...(promoted.size ? { limit_promoted_count: promoted.size } : {}),
      missing_model_sections: missing, current_entries_by_type: typeCounts,
      represented_entry_ids: [...represented], held_entry_ids: held.map(entry => entry.entry_id),
      index_pool_count: pool.length, index_candidate_count: ranked.entries.length,
      index_omitted_count: fitted.omitted, index_active_curated_count: fitted.activeCurated,
      index_reserved_count: fitted.reserved, index_unserved_curated_count: fitted.unserved,
      ...(statusTokens !== undefined ? { status_tokens: statusTokens } : {}),
      ...(withIndex ? { task_state: task.state, task_named_count: task.named, task_block_chars: task.state === 'rendered' ? task.chars : 0 } : {}),
      ...(carryOut.mentionsUnobserved ? { carry_mentions_unobserved: true as const } : {}),
      ...(input.indexBudget > 0 && ratingCarryEnabled()
        ? { carried_reserved: fitted.entries.slice(0, fitted.reserved).filter(entry => entry.rated_useful_carried).length } : {}),
    };
    return { tier_1_content: held, tier_2_content: [], listed_pins: [],
      delta_summary: null, available_state_index: [], top_tags: '', notifications: input.notifications, metadata,
      snapshot: plan };
  };
  const length = (choice: Choice, key: HeldSection) => heldSectionLength(assemble(choice, false), key);
  const lengths = (choice: Choice) =>
    Object.fromEntries(HELD_SECTIONS.map(key => [key, length(choice, key)])) as Record<HeldSection, number>;
  const fullChoice: Choice = { backbone: new Set(), profiles: new Set(), pins: new Set(), recent: recentFull };
  // A section's floor is its cheapest whole-entry form: each entry as its summary line where that is shorter than its
  // full form (entries render independently, so one pass decides each); recent changes at their 10-line floor.
  const floorChoice: Choice = { backbone: new Set(), profiles: new Set(), pins: new Set(), recent: recentFloor };
  for (const [key, set, order] of [['backbone', floorChoice.backbone, backboneOrder], ['collaborators', floorChoice.profiles, profileOrder],
    ['pins', floorChoice.pins, pinOrder]] as const) {
    let size = length(floorChoice, key);
    for (const id of order) { set.add(id); const next = length(floorChoice, key); if (next < size) size = next; else set.delete(id); }
  }
  const need = lengths(fullChoice);
  const floor = lengths(floorChoice);
  const sum = (values: Record<HeldSection, number>) => HELD_SECTIONS.reduce((total, key) => total + values[key], 0);
  // Characters outside the six sections (opening, wrapper, footer, notifications); refined after each render.
  let fixed = measureStateBlock(assemble(fullChoice, false)).modelTokens * 4 - sum(need);

  /**
   * Two passes over whole entries. First, each section shortens its least important entries until it fits its own
   * allotment (an entry whose summary line is not shorter than its full form stays full). Then the room left over,
   * from rounding to whole entries and from the allotment, restores shortened entries, most important first: to
   * sections still below their share-based minimum, in priority order, then to any section, in priority order.
   * A section is left below its minimum only when its next entry would not fit in that minimum or in the room left.
   */
  const restore = { backbone: 0, collaborators: 0, pins: 0, recent: 0 } as Record<Shortenable, number>;
  const shorten = (allot: Record<HeldSection, HeldAllotment>, space: number): Choice => {
    const choice: Choice = { backbone: new Set(), profiles: new Set(), pins: new Set(), recent: recentFull };
    type Step = { undo: () => void; redo: () => void };
    const taken: Record<Shortenable, Step[]> = { backbone: [], collaborators: [], pins: [], recent: [] };
    const size = {} as Record<Shortenable, number>;
    const ordered: Record<'backbone' | 'collaborators' | 'pins', [Set<string>, string[]]> = {
      backbone: [choice.backbone, backboneOrder], collaborators: [choice.profiles, profileOrder], pins: [choice.pins, pinOrder],
    };
    for (const key of SHORTENABLE) {
      size[key] = length(choice, key);
      if (key === 'recent') {
        while (size.recent > allot.recent.allotted && choice.recent > recentFloor) {
          choice.recent--; size.recent = length(choice, 'recent');
          taken.recent.push({ undo: () => { choice.recent++; }, redo: () => { choice.recent--; } });
        }
        continue;
      }
      const [set, order] = ordered[key];
      for (const id of order) {
        if (size[key] <= allot[key].allotted) break;
        set.add(id);
        const next = length(choice, key);
        if (next < size[key]) { size[key] = next; taken[key].push({ undo: () => { set.delete(id); }, redo: () => { set.add(id); } }); }
        else set.delete(id);
      }
    }
    let room = space - need.project - need.limits - SHORTENABLE.reduce((total, key) => total + size[key], 0);
    const shareMinimum = (key: Shortenable) =>
      Math.min(need[key], Math.max(HELD_SHARES[key] * space, Math.min(floor[key], need[key])));
    const give = (key: Shortenable, cap: number) => {
      while (taken[key].length) {
        const step = taken[key].at(-1)!;
        step.undo();
        const next = length(choice, key);
        if (next - size[key] <= room && next <= cap) { room -= next - size[key]; size[key] = next; taken[key].pop(); }
        else { step.redo(); return; }
      }
    };
    for (const key of SHORTENABLE) give(key, shareMinimum(key));
    for (const key of SHORTENABLE) give(key, Infinity);
    for (const key of SHORTENABLE) {
      const step = taken[key].at(-1);
      if (!step) { restore[key] = 0; continue; }
      step.undo(); restore[key] = length(choice, key) - size[key]; step.redo();
    }
    return choice;
  };

  let chosen: InjectionState | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const space = Math.max(0, input.modelBudget * 4 - fixed);
    const allot = allotHeldSections(space, need, floor);
    const choice = shorten(allot, space);
    const used = lengths(choice);
    const accounts = HELD_SECTIONS.map(key => ({
      section: key, share: HELD_SHARES[key], minimum: allot[key].minimum / 4, allotted: allot[key].allotted / 4,
      need: need[key] / 4, floor: Math.min(floor[key], need[key]) / 4, used: used[key] / 4,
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
    // CP-stm-088 r3: about what everything except the index would take with nothing shortened (start-fit record).
    state.metadata.held_model_full_tokens = (measured.modelTokens * 4 - sum(used) + sum(need)) / 4;
    // CP-stm-100: index_tokens is the navigation count (task block + index, §4.2); H-stale goes to metadata (§3.2).
    state.metadata.index_tokens = measured.indexTokens;
    // CP-stm-104 3.6: the same render supplies the held units' redirect triples for the start sample.
    const held = heldCitations(state);
    state.metadata.held_cited_not_current = held.stats;
    state.metadata.held_stale_pointers = held.redirects;
    chosen = state;
    const fixedNow = measured.modelTokens * 4 - sum(used);
    // The footer grows with what it reports; plan again with the larger fixed text if that pushed the block over.
    if (measured.modelTokens <= input.modelBudget || fixedNow <= fixed) break;
    fixed = fixedNow;
  }
  return chosen!;
}
