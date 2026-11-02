/**
 * CP-stm-088 r3: the session-start fit record (A1), its pattern (A2), the assessment marker that quiets the Start fit
 * notice (B1), and the sams_status view of them (D1).
 *
 * The record is runtime state in `project_meta` under START_FIT_KEY: no schema change. Only plugin session-start
 * selections with a known roster write it, after their delivery rows and under the same write lock. A failure to read
 * or write it in the ordinary way (a failed statement or a busy lock) leaves the start unaffected. It samples
 * compositions: a selection later discarded (an obsolete notice-host selection, a refused admission) may still be the
 * day's sample, so it is not proof the start was shown. The record keeps stored entry IDs (`<uuid>:<n>`), which other
 * records join on; the sams_status view shows them in display form (`<project>:<n>`).
 *
 * A start misfits when any backbone model, collaborator profile (its primary representation; `also` lines are always
 * listed) or standing pin was shown as its summary line. Recent-change lines cut toward their floor, and standing
 * decisions over their share while every model entry is full, are by design and do not count (CP §11.2 A1, DD27).
 *
 * CP-stm-104 §3.6 adds two optional fields to a sample (record version unchanged): CP-100's `held_cited_not_current` and
 * the held units' redirect triples as `stale_pointers`. Older windows' samples lack them and older readers ignore them;
 * each is validated on its own, so a malformed one is ignored without invalidating the sample. Both count in the change
 * test. The ordinary sams_status view leaves both out.
 */
import type { Database } from 'bun:sqlite';
import { ENTRY_TYPES, type InjectionState, type SnapshotRepresentation, type StartFitStatusReport } from '../types.js';
import { displayEntryId, roundedTokens } from './formatting.js';

export const START_FIT_KEY = 'start_fit';
export const START_FIT_VERSION = 1;
/** Observed start days kept: the latest UTC dates on which a recording start ran (not every active day). */
export const START_FIT_DAYS = 7;
/** Misfit days at the latest day's allowance, the latest day included, for the pattern to hold. */
export const START_FIT_PATTERN_DAYS = 2;
/** Shortened entry IDs kept per sample; `ids_total` keeps the full count. */
export const START_FIT_MAX_IDS = 64;
/** CP-stm-104: redirect triples kept per sample; `stale_pointers.total` keeps the full count. */
export const START_FIT_MAX_POINTERS = 32;
/** The assessment entry state-manager writes (Session-start model curation item 11). Its tags name what it assessed. */
export const START_FIT_ASSESSMENT = { subject_type: 'concept', subject_id: 'start-fit-assessment', section: 'start-fit' } as const;
/** Current assessment entries read per check, newest first. */
const ASSESSMENTS_READ = 20;
/** CP-stm-117 C4: an assessment tag, with the held size it assessed (`-h…`) or, written before sizes were recorded, without. */
const TAG = /^startfit-a(\d+)-b(\d+)-c(\d+)-p(\d+)(?:-h(\d+))?$/;
/**
 * CP-stm-117 C4 (v0.4, from CP-stm-119 §2.7): an assessment covers a held size up to this factor of the size it assessed;
 * a tag without a size, up to this factor of the allowance. An engineering constant, adjustable from field evidence.
 */
export const START_FIT_GROWTH = 1.2;

export const START_FIT_SECTIONS = ['backbone', 'collaborators', 'pins'] as const;
export type StartFitSection = typeof START_FIT_SECTIONS[number];
export type StartFitCounts = Record<StartFitSection, number>;

/**
 * What an assessment covers: the held allowance, how many entries each model section showed as summaries and the held
 * size in whole rendered tokens (CP-stm-117 C4; null for a tag written before sizes were recorded).
 */
export interface StartFitCondition { allowance: number; shortened: StartFitCounts; held: number | null }
/** A sampled start's condition: its size is always known. */
export type SampledCondition = StartFitCondition & { held: number };

/** One observed start day: the latest recording composition on that UTC date that changed what the day says. */
export interface StartFitSample {
  allowance: number;
  shortened: StartFitCounts;
  /** UTC date, YYYY-MM-DD. */
  day: string;
  /** Selection instant, ISO 8601 UTC. */
  at: string;
  session: string;
  notice_key: string | null;
  /** Everything except the index, as composed (rendered tokens). */
  held_tokens: number;
  /** About what everything except the index would take with nothing shortened (rendered tokens). */
  full_fit_tokens: number;
  /** Rendered tokens by which standing decisions exceed their minimum share. */
  over_share: number;
  entries: StartFitCounts;
  /** Shortened entry IDs: backbone, then profiles, then pins; at most START_FIT_MAX_IDS. */
  ids: string[];
  ids_total: number;
  /** CP-stm-104: CP-100's H-stale counts for this composition (optional; absent in older windows' samples). */
  held_cited_not_current?: HeldCitedNotCurrent;
  /** CP-stm-104: held units' redirect triples, sorted, at most START_FIT_MAX_POINTERS (optional). */
  stale_pointers?: SampledStalePointers;
}

export type HeldCitedNotCurrent = NonNullable<InjectionState['metadata']['held_cited_not_current']>;
export type StalePointerTriple = [string, 'content' | 'summary', string];
export interface SampledStalePointers { total: number; pairs: StalePointerTriple[] }

export interface StartFitRecord { version: typeof START_FIT_VERSION; days: StartFitSample[] }

export type ParsedStartFit =
  | { state: 'none' } | { state: 'malformed' } | { state: 'newer'; version: number }
  | { state: 'ok'; record: StartFitRecord };

export interface StartFitPattern {
  holds: boolean;
  /** Misfit days among the kept days at the latest day's allowance. */
  misfit_days: number;
  observed_days: number;
  latest: StartFitSample | null;
}

export interface StartFitAssessment { entry_id: string; created_at: string; conditions: StartFitCondition[] }

const isMisfit = (day: Pick<StartFitSample, 'shortened'>) => START_FIT_SECTIONS.some(key => day.shortened[key] > 0);
const counts = (pick: (key: StartFitSection) => number) =>
  Object.fromEntries(START_FIT_SECTIONS.map(key => [key, pick(key)])) as StartFitCounts;

/**
 * CP-stm-117 C4: a sample's condition. Its size H is the sample's stored `held_tokens` rounded to a whole token, derived
 * on read (version-1 records already hold `held_tokens`; no second size field is stored, nothing is backfilled).
 */
export const sampleCondition = (sample: Pick<StartFitSample, 'allowance' | 'shortened' | 'held_tokens'>): SampledCondition => ({
  allowance: sample.allowance, shortened: counts(key => sample.shortened[key]), held: Math.round(sample.held_tokens),
});

/**
 * The tag naming a condition, e.g. `startfit-a25000-b4-c11-p12-h25990`: allowance, then backbone, collaborators, pins,
 * then the held size (CP-stm-117 C4). A condition parsed from a tag without a size renders without `-h`.
 */
export const conditionTag = (condition: StartFitCondition) =>
  `startfit-a${condition.allowance}-b${condition.shortened.backbone}-c${condition.shortened.collaborators}-p${condition.shortened.pins}` +
  (condition.held === null ? '' : `-h${condition.held}`);

export function parseConditionTag(tag: unknown): StartFitCondition | null {
  const match = typeof tag === 'string' ? TAG.exec(tag) : null;
  if (!match) return null;
  const [allowance, backbone, collaborators, pins] = match.slice(1, 5).map(Number);
  const held = match[5] === undefined ? null : Number(match[5]);
  if (![allowance, backbone, collaborators, pins, held ?? 0].every(Number.isSafeInteger)) return null;
  return { allowance, shortened: { backbone, collaborators, pins }, held };
}

/** The largest whole held size an assessed size (or, for a tag without one, the allowance) covers; exact at the bound. */
const growthLimit = (size: number) => Math.floor(START_FIT_GROWTH * size + 1e-6);

/**
 * An assessment of `assessed` covers `current`: same allowance, no section has more entries shortened now, and the held
 * size has not grown past START_FIT_GROWTH times the assessed size (inclusive, so an assessment covers its own sample).
 * A tag without a size covers while the held size is at most START_FIT_GROWTH times the allowance (CP-stm-117 C4 v0.4).
 */
export const covers = (assessed: StartFitCondition, current: SampledCondition) =>
  assessed.allowance === current.allowance && START_FIT_SECTIONS.every(key => assessed.shortened[key] >= current.shortened[key])
  && current.held <= growthLimit(assessed.held ?? assessed.allowance);

/**
 * What one composed start says about fit, or null when it cannot say: an unknown roster (every profile renders, so
 * collaborators' fit is unobserved) or no section accounts.
 */
export function observeStartFit(state: InjectionState, at: string, session: string, noticeKey: string | null): StartFitSample | null {
  const plan = state.snapshot;
  const accounts = state.metadata.held_sections;
  if (!plan || plan.roster_status !== 'known' || !accounts?.length) return null;
  const account = (key: StartFitSection) => accounts.find(row => row.section === key);
  const summaryId = (rep: SnapshotRepresentation) => rep.kind === 'summary' ? [rep.entry.entry_id] : [];
  const ids = [
    ...plan.backbone.flatMap(summaryId),
    ...plan.profiles.flatMap(profile => summaryId(profile.representation)),
    ...plan.pins.flatMap(summaryId),
  ];
  const round = (value: number | undefined) => Math.round((value ?? 0) * 100) / 100;
  return {
    day: at.slice(0, 10), at, session, notice_key: noticeKey,
    allowance: Math.round(state.metadata.held_model_token_budget ?? state.metadata.selection_max_tokens ?? 0),
    shortened: counts(key => account(key)?.shortened ?? 0),
    entries: counts(key => account(key)?.entries ?? 0),
    held_tokens: round(state.metadata.held_model_tokens),
    full_fit_tokens: round(state.metadata.held_model_full_tokens),
    over_share: round(state.metadata.standing_decisions_over_share),
    ids: ids.slice(0, START_FIT_MAX_IDS), ids_total: ids.length,
    ...(state.metadata.held_cited_not_current ? { held_cited_not_current: state.metadata.held_cited_not_current } : {}),
    ...(state.metadata.held_stale_pointers ? { stale_pointers: {
      total: state.metadata.held_stale_pointers.length,
      pairs: state.metadata.held_stale_pointers.slice(0, START_FIT_MAX_POINTERS),
    } } : {}),
  };
}

const isStoredId = (value: unknown) => typeof value === 'string' && /^[^:\s]+:\d+$/.test(value);
/**
 * CP-stm-104: a sample's own stale_pointers field — 'absent' (an older window's sample), 'unreadable' (malformed), or
 * the value. Validated apart from the sample, whose Start fit data stand either way.
 */
export function samplePointers(sample: StartFitSample): 'absent' | 'unreadable' | SampledStalePointers {
  const value = (sample as { stale_pointers?: unknown }).stale_pointers;
  if (value === undefined) return 'absent';
  const v = value as SampledStalePointers;
  const ok = !!v && typeof v === 'object' && count(v.total) && Array.isArray(v.pairs)
    && v.pairs.length === Math.min(v.total, START_FIT_MAX_POINTERS)
    && v.pairs.every(pair => Array.isArray(pair) && pair.length === 3 && isStoredId(pair[0])
      && (pair[1] === 'content' || pair[1] === 'summary') && isStoredId(pair[2]));
  return ok ? v : 'unreadable';
}

/** CP-stm-104: a sample's own held_cited_not_current field, as samplePointers. */
export function sampleHeldCited(sample: StartFitSample): 'absent' | 'unreadable' | HeldCitedNotCurrent {
  const value = (sample as { held_cited_not_current?: unknown }).held_cited_not_current;
  if (value === undefined) return 'absent';
  const v = value as HeldCitedNotCurrent;
  const ok = !!v && typeof v === 'object' && count(v.citations) && count(v.entries) && typeof v.checked === 'boolean'
    && !!v.by_state && typeof v.by_state === 'object' && Object.values(v.by_state).every(count);
  return ok ? v : 'unreadable';
}

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isCounts = (value: unknown): value is StartFitCounts =>
  !!value && START_FIT_SECTIONS.every(key => count((value as StartFitCounts)[key]));
const size = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
/** A selection instant as `toISOString()` writes it, on the sample's own date. */
const isInstant = (at: unknown, day: string) => typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)
  && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at && at.slice(0, 10) === day;
const isSample = (day: StartFitSample) => !!day && typeof day.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.day)
  && isInstant(day.at, day.day) && typeof day.session === 'string' && (day.notice_key === null || typeof day.notice_key === 'string')
  && count(day.allowance) && isCounts(day.shortened) && isCounts(day.entries)
  && START_FIT_SECTIONS.every(key => day.shortened[key] <= day.entries[key])
  && [day.held_tokens, day.full_fit_tokens, day.over_share].every(size) && count(day.ids_total)
  && Array.isArray(day.ids) && day.ids.every(id => typeof id === 'string')
  && day.ids.length === Math.min(day.ids_total, START_FIT_MAX_IDS);

/**
 * A stored record. A newer format is left alone and read as unknown. Anything else that breaks what the pattern relies
 * on — a malformed sample, more than START_FIT_DAYS samples, or dates not unique and newest first — reads as malformed.
 */
export function parseStartFit(raw: string | null | undefined): ParsedStartFit {
  if (raw === null || raw === undefined) return { state: 'none' };
  try {
    const value = JSON.parse(raw) as { version?: unknown; days?: unknown };
    if (typeof value?.version === 'number' && value.version > START_FIT_VERSION) return { state: 'newer', version: value.version };
    if (value?.version !== START_FIT_VERSION || !Array.isArray(value.days) || value.days.length > START_FIT_DAYS
      || !value.days.every(isSample)) return { state: 'malformed' };
    const days = value.days as StartFitSample[];
    if (!days.every((day, i) => i === 0 || days[i - 1].day > day.day)) return { state: 'malformed' };
    return { state: 'ok', record: value as StartFitRecord };
  } catch { return { state: 'malformed' }; }
}

/**
 * CP-stm-104: each optional field through its tolerant reader, in a fixed key order, so encounter order alone never
 * reads as a change and a malformed stored field (audit F13) compares as 'unreadable' instead of throwing.
 */
const canonicalHeld = (sample: StartFitSample): string => {
  const v = sampleHeldCited(sample);
  return typeof v === 'string' ? v
    : JSON.stringify([v.citations, v.entries, v.checked, Object.entries(v.by_state).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
};
const canonicalPointers = (sample: StartFitSample): string => {
  const v = samplePointers(sample);
  return typeof v === 'string' ? v : JSON.stringify([v.total, v.pairs]);
};

/** Same day, same condition, same entry counts and the same shortened IDs: a later start that says nothing new. */
const equivalent = (a: StartFitSample, b: StartFitSample) => a.day === b.day && a.allowance === b.allowance
  && START_FIT_SECTIONS.every(key => a.shortened[key] === b.shortened[key] && a.entries[key] === b.entries[key])
  && a.ids_total === b.ids_total && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i])
  && canonicalHeld(a) === canonicalHeld(b) && canonicalPointers(a) === canonicalPointers(b);

/**
 * The record after one sampled start, or null when nothing should be written: a newer-format record (left alone); a
 * selection not newer than the day's stored sample; a start equivalent to it; or a date outside the latest
 * START_FIT_DAYS dates. A malformed record is replaced by a fresh one. Because an equivalent start writes nothing, the
 * stored instant is the day's last *change*, not its last start: a slower, different selection that finishes after a
 * newer equivalent one can still become the day's sample until the next differing start (accepted, CP §11.3 DD35).
 */
export function nextStartFit(previous: ParsedStartFit, sample: StartFitSample): StartFitRecord | null {
  if (previous.state === 'newer') return null;
  const kept = previous.state === 'ok' ? previous.record.days : [];
  const existing = kept.find(row => row.day === sample.day);
  if (existing) {
    if (sample.at < existing.at || (sample.at === existing.at && sample.session <= existing.session)) return null;
    if (equivalent(existing, sample)) return null;
  }
  const days = [sample, ...kept.filter(row => row.day !== sample.day)]
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
    .slice(0, START_FIT_DAYS);
  if (!days.includes(sample)) return null;
  return { version: START_FIT_VERSION, days };
}

/** A2: misfit on the latest observed day and on at least START_FIT_PATTERN_DAYS kept days at that day's allowance. */
export function startFitPattern(record: StartFitRecord | null): StartFitPattern {
  const days = record?.days ?? [];
  const latest = days[0] ?? null;
  const misfitDays = latest ? days.filter(day => day.allowance === latest.allowance && isMisfit(day)).length : 0;
  return { holds: !!latest && isMisfit(latest) && misfitDays >= START_FIT_PATTERN_DAYS, misfit_days: misfitDays,
    observed_days: days.length, latest };
}

/**
 * Read, advance and (when it changed) store the record. The caller runs this inside an IMMEDIATE transaction that
 * already holds the write lock, so the read is current and no other writer interleaves.
 */
export function recordStartFit(db: Database, sample: StartFitSample): boolean {
  const row = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(START_FIT_KEY);
  const next = nextStartFit(parseStartFit(row?.value), sample);
  if (!next) return false;
  db.query(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`).run(START_FIT_KEY, JSON.stringify(next));
  return true;
}

/**
 * Current start-fit assessment entries, newest first, with the conditions their tags name: at most ASSESSMENTS_READ + 1,
 * so a caller can tell when more exist than it shows. One finalized statement.
 */
export function readStartFitAssessments(db: Database): StartFitAssessment[] {
  const statement = db.prepare<{ entry_id: string; created_at: string; tags: string | null }, string[]>(
    `SELECT entry_id, created_at, tags FROM state_entries
      WHERE subject_type = ? AND subject_id = ? AND invalid_at IS NULL
        AND type IN (${ENTRY_TYPES.map(() => '?').join(', ')})
        AND epistemic_status NOT IN ('eliminated', 'superseded')
      ORDER BY created_at DESC, id DESC LIMIT ${ASSESSMENTS_READ + 1}`);
  try {
    return statement.all(START_FIT_ASSESSMENT.subject_type, START_FIT_ASSESSMENT.subject_id, ...ENTRY_TYPES).map(row => {
      let tags: unknown = [];
      try { tags = JSON.parse(row.tags ?? '[]'); } catch { tags = []; }
      const conditions = Array.isArray(tags) ? tags.map(parseConditionTag).filter((c): c is StartFitCondition => !!c) : [];
      return { entry_id: row.entry_id, created_at: row.created_at, conditions };
    });
  } finally { statement.finalize(); }
}

/** The first current assessment whose recorded condition covers the latest sample's, or null. */
export const coveringAssessment = (latest: SampledCondition, assessments: StartFitAssessment[]) =>
  assessments.find(entry => entry.conditions.some(condition => covers(condition, latest))) ?? null;

const SECTION_NAMES: Record<StartFitSection, string> = {
  backbone: 'how the project works', collaborators: 'collaborator profiles', pins: 'kept in view',
};
const tokens = roundedTokens;

/**
 * B1: the Start fit notice for state-manager's instructions: sampled facts and the condition's tag. The method lives
 * in Session-start model curation item 11, which the notice calls by name.
 */
export function formatStartFitNotice(pattern: StartFitPattern): string | null {
  const latest = pattern.latest;
  if (!pattern.holds || !latest) return null;
  const shortened = START_FIT_SECTIONS.filter(key => latest.shortened[key] > 0)
    .map(key => `${SECTION_NAMES[key]} ${latest.shortened[key]} of ${latest.entries[key]}`).join(', ');
  const over = latest.over_share > 0 ? `; standing decisions ${tokens(latest.over_share)} rendered tokens over their share` : '';
  return `## Start fit\n\n`
    + `Session starts sampled in this project showed model entries as summary lines for lack of room on ${pattern.misfit_days} of the last ${pattern.observed_days} observed start days, `
    + `at an advisory held allowance of ${tokens(latest.allowance)} rendered tokens. `
    + `Latest sample (${latest.at.slice(0, 16)}Z): ${shortened} shown as summaries${over}; `
    + `everything except the index took ${tokens(latest.held_tokens)} rendered tokens and would take about ${tokens(latest.full_fit_tokens)} with nothing shortened. `
    + `This condition is \`${conditionTag(sampleCondition(latest))}\`. Assess it within this request as Session-start model curation, item 11, Start fit, describes.`;
}

/** B1's predicate, shared with D1: the pattern holds and no current assessment covers the latest sample. */
export function startFitNoticeDue(record: StartFitRecord | null, read: () => StartFitAssessment[]): { pattern: StartFitPattern; due: boolean; covering: StartFitAssessment | null } {
  const pattern = startFitPattern(record);
  if (!pattern.holds || !pattern.latest) return { pattern, due: false, covering: null };
  const covering = coveringAssessment(sampleCondition(pattern.latest), read());
  return { pattern, due: !covering, covering };
}

/**
 * D1: the sams_status view of a project's start fit, from the project_meta value already read there. Entry IDs are
 * shown in display form for `projectName`; without a name they stay as stored.
 */
export function startFitStatus(db: Database, raw: string | null | undefined, projectName = ''): StartFitStatusReport {
  const display = (entryId: string) => displayEntryId(entryId, projectName);
  try {
    const parsed = parseStartFit(raw);
    if (parsed.state === 'none') return 'no record';
    if (parsed.state === 'malformed') return { unreadable: 'malformed record' };
    if (parsed.state === 'newer') return { unreadable: `record format ${parsed.version} is newer than this build reads` };
    const assessments = readStartFitAssessments(db);
    const pattern = startFitPattern(parsed.record);
    const latest = pattern.latest;
    // Coverage of the latest condition is reported whether or not the pattern holds; the notice needs both.
    const covering = latest ? coveringAssessment(sampleCondition(latest), assessments) : null;
    return {
      pattern_holds: pattern.holds, notice_due: pattern.holds && !covering,
      misfit_days: pattern.misfit_days, observed_days: pattern.observed_days,
      condition: latest ? conditionTag(sampleCondition(latest)) : null,
      // CP-stm-104: the ordinary view leaves the sample's console fields out, so its output is unchanged.
      latest: latest ? (({ held_cited_not_current: _h, stale_pointers: _s, ...rest }) => ({ ...rest, ids: latest.ids.map(display) }))(latest) : null,
      days: parsed.record.days.map(day => ({ day: day.day, allowance: day.allowance, shortened: day.shortened })),
      assessments: assessments.slice(0, ASSESSMENTS_READ).map(entry => ({ entry_id: display(entry.entry_id), created_at: entry.created_at, conditions: entry.conditions.map(conditionTag) })),
      assessments_clipped: assessments.length > ASSESSMENTS_READ,
      covered_by: covering ? display(covering.entry_id) : null,
    };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
