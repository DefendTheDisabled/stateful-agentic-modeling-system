/**
 * CP-stm-126 C5: what the Collaborators section holds, mechanically. Each enabled agent:model pair of the configured
 * roster gets an evidence card counted from its rated, attributed `session_agents` rows (CP §4.3's input check); a
 * written per-model profile, where one exists, renders with its card as its Agent: line; a declared, disabled
 * predecessor's card nests under its successor while the successor has fewer than 8 occasions. Old blended profiles
 * (subject without a model) are not visible. Nothing here is synthesized: every card field is a count or a copied label.
 */
import type { Database } from 'bun:sqlite';
import type { CollaboratorLine, ConfiguredRoster, RosterModelKey, SnapshotCollaborators } from '../types.js';
import { PROFILE_SUFFICIENT_OCCASIONS } from '../constants.js';
import { RETAINED_SPECIALISTS, V2_ROLES, isUnpresented, keyOf } from '../core/agent-key.js';
import { samsDebug } from '../core/debug.js';
import { attributionValid, type AttributionRow } from '../session/served-model.js';
import { eventTimeMs } from '../core/entry-events.js';
import { isProfile, navigation, newestCreated, type SnapshotData, type SnapshotRow } from './snapshot-data.js';
import type { ModelPredecessors } from '../plugin/config.js';

export interface AttributedAssessment {
  pair: string; agentKey: string; model: string; basis: string;
  occasion: string; createdAt: string; createdMs: number; rating: string | null; taskType: string | null;
}

const RATING_ORDER = ['exceptional', 'excellent', 'high', 'good-high', 'good', 'medium-high', 'medium', 'low'];
const BASIS_RANK: Record<string, number> = { named: 0, notes: 1, tree: 2, config: 3 };
const BASIS_LABEL: Record<string, string> = { named: 'named', notes: 'notes', tree: 'tree-inferred', config: 'configured' };
const TASK_LABEL_MAX = 28;
const K = PROFILE_SUFFICIENT_OCCASIONS;

export const pairKey = (agentKey: string, model: string) => `${agentKey}:${model}`;
const modelId = (model: string) => model.slice(model.indexOf('/') + 1);
const provider = (model: string) => model.slice(0, model.indexOf('/'));
/** `modelID (provider)`: a model named once, without alias or variant. */
export const shortModel = (model: string) => `${modelId(model)} (${provider(model)})`;

/** The pair a Performance Patterns subject names (`<agent>:<provider>/<model>`), or null for an old blended profile. */
export function profilePair(subjectId: string | null): string | null {
  if (!subjectId) return null;
  const at = subjectId.indexOf(':');
  if (at <= 0) return null;
  const model = subjectId.slice(at + 1);
  if (!/^[^/\s]+\/\S+$/.test(model)) return null;
  return pairKey(keyOf(subjectId.slice(0, at)), model);
}
export const isPerModelProfile = (row: Pick<SnapshotRow, 'subject_id'>) => profilePair(row.subject_id) !== null;

/**
 * One indexed read per start: attributed rows only, each re-checked against its stored inputs (CP §4.3). A database
 * before migration 22 has no model column, so nothing is attributed. Any other read failure is a fault, not an absence:
 * it is logged and the start goes on without cards rather than failing.
 */
export function readAttributedAssessments(db: Database, selectedMs: number): AttributedAssessment[] {
  type Row = AttributionRow & { quality_rating: string | null; task_type: string | null };
  let rows: Row[];
  try {
    const columns = db.prepare<{ name: string }, []>("SELECT name FROM pragma_table_xinfo('session_agents')");
    let hasModel: boolean;
    try { hasModel = columns.all().some(column => column.name === 'model'); } finally { columns.finalize(); }
    if (!hasModel) return [];
    const statement = db.prepare<Row, []>(`SELECT agent_id, session_id, assessed_session_id, created_at, notes, quality_rating, task_type,
      model, model_basis, model_evidence FROM session_agents WHERE model IS NOT NULL`);
    try { rows = statement.all(); } finally { statement.finalize(); }
  } catch (error) {
    samsDebug.warn('injection', 'Attributed assessments unreadable; Collaborators shows no cards', {
      error: error instanceof Error ? error.message : String(error) });
    return [];
  }
  const result: AttributedAssessment[] = [];
  for (const row of rows) {
    if (!attributionValid(row)) continue;
    const createdMs = eventTimeMs(row.created_at);
    if (createdMs === null || createdMs > selectedMs) continue;
    const agentKey = keyOf(row.agent_id);
    result.push({ pair: pairKey(agentKey, row.model!), agentKey, model: row.model!, basis: row.model_basis!,
      occasion: `${row.session_id}\u0000${row.created_at.slice(0, 10)}`, createdAt: row.created_at, createdMs,
      rating: row.quality_rating, taskType: row.task_type });
  }
  return result;
}

export interface PairCard { occasions: number; text: string | null; lastMs: number }

/** CP §7.2's card fields from a pair's rated, attributed rows; `sparse` adds `(<8)` below the threshold. */
export function pairCard(rows: readonly AttributedAssessment[], sparse: boolean): PairCard {
  const rated = rows.filter(row => row.rating !== null);
  if (!rated.length) return { occasions: 0, text: null, lastMs: -Infinity };
  const occasions = new Map<string, string>();
  for (const row of rated) {
    const basis = occasions.get(row.occasion);
    if (!basis || BASIS_RANK[row.basis] < BASIS_RANK[basis]) occasions.set(row.occasion, row.basis);
  }
  const n = occasions.size;
  const recent = [...rated].sort((a, b) => b.createdMs - a.createdMs || b.createdAt.localeCompare(a.createdAt));
  const lastFive = recent.slice(0, 5).map(row => row.rating!);
  const tally = RATING_ORDER.filter(rating => lastFive.includes(rating))
    .map(rating => `${rating} ${lastFive.filter(value => value === rating).length}`).join(', ');
  const tasks = [...new Set(recent.flatMap(row => row.taskType ? [row.taskType] : []))].slice(0, 3)
    .map(task => task.length > TASK_LABEL_MAX ? `${task.slice(0, TASK_LABEL_MAX - 1)}…` : task);
  const byBasis: Record<string, number> = {};
  for (const basis of occasions.values()) byBasis[basis] = (byBasis[basis] ?? 0) + 1;
  const bases = Object.keys(BASIS_RANK).filter(basis => byBasis[basis]).map(basis => `${BASIS_LABEL[basis]} ${byBasis[basis]}`).join(', ');
  const text = `assessed on ${n} occasion${n === 1 ? '' : 's'} here${sparse && n < K ? ` (<${K})` : ''} · last ${recent[0].createdAt.slice(0, 10)}`
    + ` · recent ${tally}${tasks.length ? ` · ${tasks.join(', ')}` : ''} · ${bases}`;
  return { occasions: n, text, lastMs: recent[0].createdMs };
}

/** The model once: aliases that differ from the model ID prefix it; the declared variant(s) follow the provider. */
export function modelLabel(model: string, keys: readonly RosterModelKey[]): string {
  const id = modelId(model);
  const aliases = [...new Set(keys.flatMap(key => key.alias && key.alias !== id ? [key.alias] : []))];
  const variants = [...new Set(keys.flatMap(key => key.variant ? [key.variant] : []))];
  return `${aliases.length ? `${aliases.join(', ')} = ` : ''}${id} (${provider(model)}${variants.length ? `, variant ${variants.join('/')}` : ''})`;
}

export interface CollaboratorSelection {
  /** Whether a Performance Patterns row (current or retired) is visible: its pair is enabled or a shown predecessor. */
  visible: (row: SnapshotRow) => boolean;
  /** Written profiles of enabled pairs, newest first: the planner's shortenable units, keyed by pair. */
  pairGroups: Map<string, SnapshotRow[]>;
  /** The newest written profile of each shown predecessor: held summary units (1(c)). */
  predecessorRows: SnapshotRow[];
  /** Every row the section represents (all of each shown pair's current profiles), kept out of the index pool. */
  reservedRows: SnapshotRow[];
  section: SnapshotCollaborators;
  /** Latest attributed assessment per pair (planner order: least recently assessed first). */
  lastAssessed: Map<string, number>;
}

export function selectCollaborators(input: {
  db: Database; data: SnapshotData; current: readonly SnapshotRow[]; roster: ConfiguredRoster;
  predecessors: ModelPredecessors; displayId: (entryId: string) => string;
}): CollaboratorSelection {
  const { data, roster, predecessors } = input;
  const assessments = readAttributedAssessments(input.db, data.selectedMs);
  const rowsByPair = new Map<string, AttributedAssessment[]>();
  for (const row of assessments) { const list = rowsByPair.get(row.pair) ?? []; list.push(row); rowsByPair.set(row.pair, list); }
  const cardOf = (pair: string, sparse: boolean) => pairCard(rowsByPair.get(pair) ?? [], sparse);
  // Planner order (least recently assessed first) uses the rated rows the card counts, so it agrees with each card's last.
  const lastAssessed = new Map<string, number>();
  for (const pair of rowsByPair.keys()) { const last = cardOf(pair, false).lastMs; if (last > -Infinity) lastAssessed.set(pair, last); }

  const profilesByPair = new Map<string, SnapshotRow[]>();
  for (const row of input.current) {
    if (!isProfile(row)) continue;
    const pair = profilePair(row.subject_id);
    if (!pair) continue;
    const group = profilesByPair.get(pair) ?? []; group.push(row); profilesByPair.set(pair, group);
  }
  for (const group of profilesByPair.values()) group.sort(newestCreated);

  const visiblePairs = new Set<string>();
  const pairGroups = new Map<string, SnapshotRow[]>();
  const predecessorRows: SnapshotRow[] = [];
  const reservedRows: SnapshotRow[] = [];

  if (roster.status !== 'known') {
    // §7.5: one compact line per mapped role with attributed evidence or per-model profiles; no bodies, no predecessors.
    // Unmapped and retired IDs (associate-chatgpt, state-updater, principal-gemini, odd spellings) join no role.
    const mapped = new Set<string>([...V2_ROLES, ...RETAINED_SPECIALISTS].filter(role => !isUnpresented(role)));
    const roles = [...new Set([...assessments.map(row => row.agentKey),
      ...[...profilesByPair.keys()].map(pair => pair.slice(0, pair.indexOf(':')))])].filter(role => mapped.has(role)).sort();
    const lines = roles.map(role => {
      const pairs = [...rowsByPair.keys()].filter(pair => pair.startsWith(`${role}:`))
        .map(pair => ({ model: pair.slice(role.length + 1), card: cardOf(pair, false) }))
        .filter(item => item.card.occasions > 0).sort((a, b) => b.card.lastMs - a.card.lastMs || a.model.localeCompare(b.model));
      const profiles = [...profilesByPair].filter(([pair]) => pair.startsWith(`${role}:`))
        .map(([pair, group]) => `${input.displayId(group[0].entry_id)} (${modelId(pair.slice(role.length + 1))})`);
      const models = pairs.map(item => `${shortModel(item.model)} ${item.card.occasions} occasion${item.card.occasions === 1 ? '' : 's'}`);
      return `- ${role}: ${models.length ? models.join(', ') : 'no rated attributed assessments'}${profiles.length ? ` · per-model profiles ${profiles.join(', ')}` : ''}`;
    });
    return { visible: () => false, pairGroups, predecessorRows, reservedRows, lastAssessed,
      section: { headings: [], unknown_roster: lines } };
  }

  const headings: SnapshotCollaborators['headings'] = [];
  // Principals and state-manager get no heading, card or profile (agent-key.ts UNPRESENTED_ROLES).
  const presented = roster.agents.filter(agent => !isUnpresented(agent.name));
  // A predecessor is "no longer enabled" only when no heading of its role enables it: before the switchover two old IDs
  // can map to one role (session 4's F1). Where a role's shared predecessor first nested, by successor and heading.
  const roleEnabled = new Map<string, Set<string>>();
  for (const agent of presented) {
    if (agent.keys === undefined) continue;
    const role = keyOf(agent.name), enabled = roleEnabled.get(role) ?? new Set<string>();
    for (const key of agent.keys) enabled.add(key.model);
    roleEnabled.set(role, enabled);
  }
  const shownPredecessors = new Map<string, Map<string, { heading: string; successor: string }>>();
  for (const agent of presented) {
    const lines: CollaboratorLine[] = [];
    if (agent.keys === undefined) {
      // A roster without structured keys (an older builder) names its models only; there is no pair to count.
      lines.push({ kind: 'text', text: `- ${agent.models.join(', ') || 'model configuration unknown'}` });
      headings.push({ agent: agent.name, lines });
      continue;
    }
    const role = keyOf(agent.name);
    const models = [...new Set(agent.keys.map(key => key.model))];
    const enabled = roleEnabled.get(role)!;
    const unassessed: string[] = [];
    for (const model of models) {
      const pair = pairKey(role, model);
      const label = modelLabel(model, agent.keys.filter(key => key.model === model));
      const card = cardOf(pair, true);
      const predecessor = predecessors[role]?.[model];
      const shown = shownPredecessors.get(role) ?? new Map<string, { heading: string; successor: string }>();
      const declared = !!predecessor && !enabled.has(predecessor) && card.occasions < K;
      const showPredecessor = declared && !shown.has(predecessor!);
      // A predecessor two successors share nests once; the later successor points back to it (session 4, answer 3).
      const firstShown = declared && !showPredecessor ? shown.get(predecessor!) : undefined;
      visiblePairs.add(pair);
      const group = profilesByPair.get(pair);
      if (group && !pairGroups.has(pair)) {
        pairGroups.set(pair, group); reservedRows.push(...group);
        lines.push({ kind: 'profile', pair, agent_line: `Agent: ${agent.name} · ${label} · ${card.text ?? 'not yet assessed here'}` });
      } else if (card.occasions === 0 && !showPredecessor && !firstShown) {
        unassessed.push(label); continue;
      } else {
        lines.push({ kind: 'text', text: `- ${label}: ${card.text ?? 'not yet assessed here'}` });
      }
      if (firstShown) {
        const where = firstShown.heading === agent.name ? firstShown.successor : `${firstShown.heading}'s ${firstShown.successor}`;
        lines.push({ kind: 'text', text: `  - replaced ${shortModel(predecessor!)}: its record is shown above, under ${where}` });
        continue;
      }
      if (!showPredecessor) continue;
      shown.set(predecessor!, { heading: agent.name, successor: modelId(model) }); shownPredecessors.set(role, shown);
      const previous = pairKey(role, predecessor!);
      visiblePairs.add(previous);
      const own = cardOf(previous, false);
      const profiles = profilesByPair.get(previous);
      if (profiles) { reservedRows.push(...profiles); predecessorRows.push(profiles[0]); }
      lines.push({ kind: 'predecessor',
        text: own.occasions === 0 ? `  - replaced ${shortModel(predecessor!)}, no longer enabled: no attributed record here`
          : `  - replaced ${shortModel(predecessor!)}, no longer enabled; its own record, not ${modelId(model)}'s: ${own.text}`,
        ...(profiles ? { summary: navigation(profiles[0], data) } : {}) });
    }
    if (unassessed.length) lines.push({ kind: 'text', text: `- not yet assessed here: ${unassessed.join(', ')}` });
    if (!models.length) lines.push({ kind: 'text', text: `- inherits the session's model` });
    headings.push({ agent: agent.name, lines });
  }
  const visible = (row: SnapshotRow) => { const pair = profilePair(row.subject_id); return pair !== null && visiblePairs.has(pair); };
  return { visible, pairGroups, predecessorRows, reservedRows, lastAssessed, section: { headings } };
}
