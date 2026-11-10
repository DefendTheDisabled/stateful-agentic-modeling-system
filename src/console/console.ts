/**
 * CP-stm-104 §3.2: the Search Console — a bounded, read-only report of SAMS's own health for reviewers and directors:
 * session-start currency and size (H-stale, H-size), search delivery (Q-empty, Q-hidden, with holder-lane rows counted
 * apart as `search.lane`, never as ranked rows), stale fetches (F-stale) and
 * the repair loop's queue health (items, outcomes and their verification; the SAMS check funnel; ownership pointers;
 * cost signals; opportunity; switches), with context figures and the review audit frame. Monitoring only: no figure
 * drives ranking or the offer. Missing sources report unknown, never zero.
 */
import type { Database } from 'bun:sqlite';
import { ownProjectForms, type OwnProjectForms } from '../core/citations.js';
import { findReplacements } from '../core/replacement.js';
import { START_FIT_KEY, parseStartFit, samplePointers, sampleHeldCited, type StartFitSample } from '../injection/start-fit.js';
import { searchObservationProcessCounters } from '../plugin/search-observations.js';
import { citationRepointOnly, entryByNumber, parseNotes, readWrites, recordState, successorChain, type FindingNotes } from '../repair/findings.js';
import { buildQueue } from '../repair/queue.js';
import { OWNERSHIP_CUE, citingSentences, entryNumber, type StateClass } from '../repair/keys.js';
import { readFunnel } from './funnel.js';
import { laneRowsOf, verifyRepair, type Verification } from './verify.js';
import { once } from './sql.js';

export const CONSOLE_MAX_DAYS = 42;
export const CONSOLE_FULL_PROJECTS = 3;
export const CONSOLE_PROJECT_MAX_BYTES = 8192;
const EXAMPLES = 5;
/** Review lists the audit reads in full, up to this many, with the omitted count beside them (audit F16). */
const REVIEW_LIST_MAX = 50;
const DAY_MS = 24 * 3600 * 1000;
const REFETCH_WINDOW_MS = 30 * 60 * 1000;

const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const sqliteText = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const isSm = (agent: string | null | undefined) => !!agent && /state[-_]manager/i.test(agent);
const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Distinct roots, the largest root's share and the median per root, for a count spread over roots. */
function clustering(roots: Array<string | null>): { roots: number; largest_root_share: number | null; median_per_root: number | null } {
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(root ?? '(unknown root)', (counts.get(root ?? '(unknown root)') ?? 0) + 1);
  const values = [...counts.values()];
  const total = values.reduce((a, b) => a + b, 0);
  return { roots: counts.size, largest_root_share: total ? Math.max(...values) / total : null, median_per_root: median(values) };
}

interface Observation {
  event_seq: number; kind: 'search' | 'fetch'; root: string | null; session: string | null; agent: string | null;
  at: number; version: number; payload: any;
}

function readObservations(db: Database, sinceMs: number): { rows: Observation[]; unreadable: number; missing: boolean } {
  const rows: Observation[] = [];
  let unreadable = 0;
  const present = once(db).query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'search_observations'").get()?.n ?? 0;
  if (!present) return { rows, unreadable, missing: true };
  const statement = db.prepare<{ event_seq: number; kind: 'search' | 'fetch'; root_session_id: string | null; executor_session_id: string | null;
    observed_agent_id: string | null; started_at_ms: number; payload_version: number; payload_json: string }, [number]>(
    `SELECT event_seq, kind, root_session_id, executor_session_id, observed_agent_id, started_at_ms, payload_version, payload_json
       FROM search_observations WHERE started_at_ms >= ? ORDER BY event_seq`);
  try {
    for (const row of statement.all(sinceMs)) {
      try {
        rows.push({ event_seq: row.event_seq, kind: row.kind, root: row.root_session_id, session: row.executor_session_id, agent: row.observed_agent_id,
          at: row.started_at_ms, version: row.payload_version, payload: JSON.parse(row.payload_json) });
      } catch { unreadable++; }
    }
  } finally { statement.finalize(); }
  return { rows, unreadable, missing: false };
}

const isKnownId = (query: unknown) => typeof query === 'string' && /^\s*[^\s:]+:\d+\s*$/.test(query);

function searchMetrics(rows: Observation[]) {
  const searches = rows.filter(r => r.kind === 'search');
  const v2 = searches.filter(r => r.version >= 2 && r.payload?.surface !== 'mcp_bridge');
  const roleOf = (r: Observation) => (isSm(r.agent) ? 'state_manager' : r.agent ? 'working' : 'unknown');
  const qEmpty: Observation[] = [], zeroMatch: Observation[] = [], intentional: Observation[] = [], errors: Observation[] = [];
  let atRisk = 0, deferred = 0, deferredFollowed = 0, deferredPages = 0;
  // CP-stm-114 (payload v3): Q-empty, zero-match and Q-hidden are defined on the rows the ranked list owes (CP-stm-104 §3.2:
  // `total_matches` beyond the offset, `page`), so a holder-lane row, which is not owed, enters none of them. What the
  // rendered output held of the lane is counted here apart, from the `delivered` flags; no figure gives a lane row a rank.
  const lane = { owl_searches: 0, rows_selected: 0, rows_delivered: 0, searches_delivering: 0,
    zero_match_searches_delivering: 0, q_empty_searches_delivering: 0, rows_at_risk: 0 };
  for (const r of v2) {
    const p = r.payload;
    if (p.error_code) { errors.push(r); continue; }
    const offset = Number(p.effective?.offset ?? 0);
    const total = Number(p.total_matches ?? 0);
    const page: unknown[] = Array.isArray(p.page) ? p.page : [];
    const produced = p.produced ?? {};
    const limit = produced.native_truncation;
    const crossed = !!limit && ((produced.utf8_bytes ?? 0) > limit.bytes || (produced.lines ?? 0) > limit.lines);
    const held = laneRowsOf(p), delivered = held.rows.filter(row => row.delivered).length;
    if (held.owl) lane.owl_searches++;
    lane.rows_selected += held.rows.length;
    lane.rows_delivered += delivered;
    if (delivered) lane.searches_delivering++;
    if (total === 0) { zeroMatch.push(r); if (delivered) lane.zero_match_searches_delivering++; }
    else if (offset >= total) intentional.push(r);
    else if (page.length === 0 || crossed) { qEmpty.push(r); if (delivered) lane.q_empty_searches_delivering++; }
    if (crossed) { atRisk += page.length; lane.rows_at_risk += delivered; }
    const d = Number(p.presentation?.deferred_to_next_page ?? 0);
    if (d > 0) {
      deferred += d; deferredPages++;
      const next = p.next_offset;
      if (next !== null && next !== undefined && searches.some(s => s.event_seq > r.event_seq && s.root === r.root && s.root !== null
        && Number(s.payload?.effective?.offset ?? -1) === Number(next))) deferredFollowed++;
    }
  }
  const byRole = (list: Observation[]) => list.reduce<Record<string, number>>((acc, r) => { acc[roleOf(r)] = (acc[roleOf(r)] ?? 0) + 1; return acc; }, {});
  return {
    searches: searches.length, v2_searches: v2.length, v1_searches: searches.filter(r => r.version < 2).length,
    bridge_searches: searches.filter(r => r.payload?.surface === 'mcp_bridge').length,
    known_id_searches: searches.filter(r => isKnownId(r.payload?.request?.values?.query)).length,
    q_empty: { count: qEmpty.length, by_role: byRole(qEmpty), ...clustering(qEmpty.map(r => r.root)),
      zero_match: zeroMatch.length, intentional_empty_pages: intentional.length, errors_excluded: errors.length,
      v1: 'not computed in the console',
      examples: qEmpty.slice(-EXAMPLES).map(r => ({ query: String(r.payload?.request?.values?.query ?? '').slice(0, 120), total_matches: r.payload?.total_matches, agent: r.agent })) },
    q_hidden: { rows_at_risk: atRisk, deferred_rows: deferred, deferred_pages: deferredPages, deferred_pages_followed: deferredFollowed },
    // CP-stm-114: holder-lane rows, in rows and searches of the v2+ native, non-error population above. `owl_searches` is the
    // denominator (searches carrying OWL facts); a selected row the output omitted is in `rows_omitted`, not delivered.
    lane: { ...lane, rows_omitted: lane.rows_selected - lane.rows_delivered,
      unit: 'lane rows are unranked and are counted in none of q_empty, zero_match or q_hidden; searches_delivering counts searches that showed at least one' },
  };
}

function fetchMetrics(db: Database, forms: OwnProjectForms, rows: Observation[]) {
  const fetches = rows.filter(r => r.kind === 'fetch');
  const own = new Set([forms.canonical, ...forms.prefixes].filter(Boolean).map(p => `${p}:`));
  const ownId = (id: string) => [...own].some(prefix => id.startsWith(prefix));
  const numbers = new Set<string>();
  for (const r of fetches) for (const q of r.payload?.requested ?? []) if (typeof q.canonical_id === 'string' && ownId(q.canonical_id)) numbers.add(entryNumber(q.canonical_id));
  const invalid = new Map<string, number>();
  const list = [...numbers];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const statement = db.prepare<{ entry_id: string; invalid_at: string | null }, string[]>(
      `SELECT entry_id, invalid_at FROM state_entries WHERE invalid_at IS NOT NULL AND entry_id IN (${chunk.map(() => '?').join(',')})`);
    try { for (const row of statement.all(...chunk.map(n => `${forms.canonical}:${n}`))) invalid.set(entryNumber(row.entry_id), sqliteMs(row.invalid_at!)); }
    finally { statement.finalize(); }
  }
  const stale: Array<{ r: Observation; id: string; delivered: boolean | 'unknown' }> = [];
  let foreign = 0;
  for (const r of fetches) {
    for (const q of r.payload?.requested ?? []) {
      if (typeof q.canonical_id !== 'string') continue;
      if (!ownId(q.canonical_id)) { foreign++; continue; }
      const at = invalid.get(entryNumber(q.canonical_id));
      if (at !== undefined && at <= r.at) stale.push({ r, id: q.canonical_id, delivered: r.version >= 2 ? q.returned_visible === true && q.in_part === 'whole' : 'unknown' });
    }
  }
  const role = (r: Observation) => (isSm(r.agent) ? 'state_manager' : r.agent ? 'working' : 'unknown');
  const byRole = stale.reduce<Record<string, number>>((acc, s) => { acc[role(s.r)] = (acc[role(s.r)] ?? 0) + 1; return acc; }, {});
  return {
    fetch_calls: fetches.length,
    f_stale: { requested_ids: stale.length, by_role: byRole, delivered_whole: stale.filter(s => s.delivered === true).length,
      delivery_unknown: stale.filter(s => s.delivered === 'unknown').length, foreign_ids: foreign, foreign_currency: 'unknown',
      ...clustering(stale.map(s => s.r.root)),
      examples: stale.slice(-EXAMPLES).map(s => ({ id: `${forms.name}:${entryNumber(s.id)}`, agent: s.r.agent })) },
  };
}

function contextFigures(rows: Observation[]) {
  const searches = rows.filter(r => r.kind === 'search');
  const role = (r: Observation) => (isSm(r.agent) ? 'state_manager' : r.agent ? 'working' : 'unknown');
  const count = (list: Observation[]) => list.reduce<Record<string, number>>((acc, r) => { acc[role(r)] = (acc[role(r)] ?? 0) + 1; return acc; }, {});
  let followed = 0, reformulated = 0;
  for (const s of searches) {
    if (!s.root) continue;
    const later = rows.filter(r => r.root === s.root && r.event_seq > s.event_seq);
    const nextSearch = later.find(r => r.kind === 'search');
    const fetchBefore = later.find(r => r.kind === 'fetch' && (!nextSearch || r.event_seq < nextSearch.event_seq) && r.at - s.at <= REFETCH_WINDOW_MS);
    if (fetchBefore) followed++;
    else if (nextSearch && nextSearch.at - s.at <= 5 * 60 * 1000) reformulated++;
  }
  return { searches_by_role: count(searches), fetches_by_role: count(rows.filter(r => r.kind === 'fetch')),
    fetch_after_search_rate: searches.length ? followed / searches.length : null, reformulated_within_5_minutes: reformulated };
}

function startMetrics(db: Database, days: StartFitSample[], sinceMs: number) {
  // Audit F1: the record keeps its days newest first.
  const kept = days.filter(d => sqliteMs(d.at) >= sinceMs);
  const latest = kept[0] ?? null;
  const held = latest ? sampleHeldCited(latest) : 'absent';
  const pointers = latest ? samplePointers(latest) : 'absent';
  // H-size: the status entry's size at each sample time, from the change history (CP-091).
  const statuses = (() => {
    const statement = db.prepare<{ id: number; created_at: string; invalid_at: string | null; content: string }, []>(
      `SELECT id, created_at, invalid_at, content FROM state_entries WHERE type = 'project_state' AND section = 'project-status'`);
    try { return statement.all(); } finally { statement.finalize(); }
  })();
  const statusAt = (at: string): number | 'unknown' => {
    const t = sqliteMs(at);
    const row = statuses.filter(s => sqliteMs(s.created_at) <= t && (s.invalid_at === null || sqliteMs(s.invalid_at) > t))
      .sort((a, b) => sqliteMs(b.created_at) - sqliteMs(a.created_at))[0];
    if (!row) return 'unknown';
    const statement = db.prepare<{ new_value: string }, [number, string]>(
      `SELECT new_value FROM state_history WHERE state_entry_id = ? AND field_changed = 'content' AND created_at <= datetime(?) ORDER BY sequence_number DESC LIMIT 1`);
    try {
      const hit = statement.get(row.id, at);
      const text = hit?.new_value ?? (row.invalid_at === null ? row.content : null);
      return text === null || text === undefined ? 'unknown' : Math.ceil(text.length / 4);
    } finally { statement.finalize(); }
  };
  return {
    h_stale: latest === null ? { state: 'no sample in the window' } : {
      day: latest.day, held_cited_not_current: held === 'absent' ? 'unknown (sample from an older window)' : held === 'unreadable' ? 'unknown (unreadable)' : held,
      redirects: pointers === 'absent' ? 'unknown (sample from an older window)' : pointers === 'unreadable' ? 'unknown (unreadable)' : pointers.total,
      days: kept.map(d => { const h = sampleHeldCited(d); return { day: d.day, citations: typeof h === 'object' ? h.citations : 'unknown' }; }),
    },
    h_size: { days: kept.map(d => ({ day: d.day, status_tokens: statusAt(d.at), held_tokens: d.held_tokens, full_fit_tokens: d.full_fit_tokens,
      allowance: d.allowance, shortened: d.shortened })) },
  };
}

/** A review list: every item up to REVIEW_LIST_MAX, then the count left out. */
function listed(items: string[]): { items: string[]; omitted: number } {
  return { items: items.slice(0, REVIEW_LIST_MAX), omitted: Math.max(0, items.length - REVIEW_LIST_MAX) };
}

/**
 * v0.9: a content write is wide unless it only repointed citations of one of the unit's sampled stale entries to that
 * entry's successors (the offer's one allowed change, citationRepointOnly); a removed citation is wide. 'unresolved'
 * means a known non-retired lineage target beyond the 256-step width allowance, other than the current head.
 */
function wideContentWrite(db: Database, before: string, after: string, cited: readonly string[], forms: OwnProjectForms): boolean | 'unresolved' {
  const old = before === 'null' ? '' : before;
  const results = cited.map(c => citationRepointOnly(old, after, c, successorChain(db, forms, c), forms, null));
  if (results.some(r => typeof r === 'number' && r > 0)) return false;
  return results.includes('unresolved') ? 'unresolved' : true;
}

/** The first write in the window that removed (repointed or dropped) a citation of `cited` from the unit's field. */
function removingWrite(db: Database, forms: OwnProjectForms, unitPk: number, cited: string, field: 'content' | 'summary', sinceMs: number): number | null {
  const column = field === 'summary' ? 'compact_summary' : 'content';
  const count = (text: string) => citingSentences(text, cited, forms.name, forms.uuid).length;
  for (const write of readWrites(db, unitPk, sqliteText(sinceMs))) {
    const change = write.fields.get(column);
    if (!change || change.old === null) continue;
    // The removing change's own history row, as a receipt names it (audit E1).
    if (count(change.new === 'null' ? '' : change.new) < count(change.old === 'null' ? '' : change.old)) return change.id;
  }
  return null;
}

interface Record104 { finding_id: string; state_entry_id: number | null; detected_at: string; notes: FindingNotes | null; raw: boolean }

function readRecords(db: Database): Record104[] {
  const statement = db.prepare<{ finding_id: string; state_entry_id: number | null; detected_at: string; notes: string | null }, []>(
    `SELECT finding_id, state_entry_id, detected_at, notes FROM validation_findings WHERE finding_id >= 'cp104:' AND finding_id < 'cp104;' ORDER BY id`);
  try {
    return statement.all().map(row => ({ finding_id: row.finding_id, state_entry_id: row.state_entry_id, detected_at: row.detected_at,
      notes: parseNotes(row.notes), raw: !!row.notes && !parseNotes(row.notes) }));
  } finally { statement.finalize(); }
}

/** An entry's stored ID from its row id ('?' when the row is gone). */
const entryRowId = (db: Database, pk: number): string =>
  once(db).query<{ entry_id: string }, [number]>('SELECT entry_id FROM state_entries WHERE id = ?').get(pk)?.entry_id ?? '?';

function queueHealth(db: Database, forms: OwnProjectForms, records: Record104[], days: StartFitSample[], sinceMs: number, nowMs: number,
  repairOffers: boolean | 'unknown', hostDb: Database | null) {
  const build = buildQueue(db, { now: nowMs });
  const outcomes: Record<string, number> = {}, diagnoses: Record<string, number> = {}, origins: Record<string, number> = {};
  const verification: Record<Verification, number> = { valid: 0, delivered: 0, pending: 0, unverified: 0, not_computed: 0 };
  let deferrals = 0, stuck = 0, routed = 0, routedRevised = 0;
  const callerAttributed: string[] = [];
  const noChangeOnCue: string[] = [];
  const outcomeSessions = new Set<string>();
  const repairs: Array<{ entry: string; at: string; session: string; history_id: number }> = [];
  // Audit F10: one correction can settle several records; it is verified and counted once, under every origin it served.
  const rank: Record<Verification, number> = { delivered: 4, valid: 3, pending: 2, unverified: 1, not_computed: 0 };
  const receipts = new Map<string, { verification: Verification; origins: Map<string, Verification> }>();
  for (const record of records) {
    const state = recordState(record.notes);
    if (state.full || state.deferrals >= 3) stuck++;
    if (state.routed) {
      routed++;
      const target = record.state_entry_id;
      if (target !== null && record.notes?.routed_at) {
        const revised = once(db).query<{ n: number }, [number, string]>(
          'SELECT COUNT(*) AS n FROM state_history WHERE state_entry_id = ? AND created_at > datetime(?)').get(target, record.notes.routed_at)?.n ?? 0;
        if (revised > 0) routedRevised++;
      }
    }
    for (const outcome of record.notes?.outcomes ?? []) {
      if (sqliteMs(outcome.at) < sinceMs) continue;
      outcomes[outcome.outcome] = (outcomes[outcome.outcome] ?? 0) + 1;
      if (outcome.diagnosis) diagnoses[outcome.diagnosis] = (diagnoses[outcome.diagnosis] ?? 0) + 1;
      origins[outcome.origin] = (origins[outcome.origin] ?? 0) + 1;
      if (outcome.outcome === 'deferred') deferrals++;
      outcomeSessions.add(outcome.session);
      if (outcome.repair) {
        const key = `${outcome.repair.entry_id}#${outcome.repair.history_id}`;
        const verified = verifyRepair({ db, forms, nowMs }, record.finding_id, record.notes!, outcome);
        // Audit C1: a write attributed to the state-manager's director may have been the director's own work, so an
        // offer repair bound to one is counted apart, for the review audit to confirm before it counts as offer yield.
        const origin = outcome.origin === 'offer' && outcome.repair.attribution === 'caller' ? 'offer_caller_attributed' : outcome.origin;
        const seen = receipts.get(key);
        if (!seen) {
          receipts.set(key, { verification: verified, origins: new Map([[origin, verified]]) });
          repairs.push({ entry: outcome.repair.entry_id, at: outcome.at, session: outcome.session, history_id: outcome.repair.history_id });
        } else {
          const had = seen.origins.get(origin);
          if (!had || rank[verified] > rank[had]) seen.origins.set(origin, verified);
          if (rank[verified] > rank[seen.verification]) seen.verification = verified;
        }
        if (outcome.repair.attribution === 'caller') callerAttributed.push(`${record.finding_id} (${outcome.repair.entry_id})`);
      }
      if (outcome.outcome === 'no_change' && record.finding_id.startsWith('cp104:stale:')) noChangeOnCue.push(`${record.finding_id} ${outcome.at}`);
    }
  }
  const byOrigin: Record<string, Record<Verification, number>> = {};
  for (const { verification: v, origins: perOrigin } of receipts.values()) {
    verification[v]++;
    // Each origin is credited with its own outcome's verification, not the best of another origin's.
    for (const [origin, own] of perOrigin) { byOrigin[origin] ??= { valid: 0, delivered: 0, pending: 0, unverified: 0, not_computed: 0 }; byOrigin[origin][own]++; }
  }
  // (c) ownership pointers over the kept samples, classified now.
  const kept = days.filter(d => sqliteMs(d.at) >= sinceMs);
  const pairs = new Map<string, [string, 'content' | 'summary', string]>();
  for (const day of kept) { const p = samplePointers(day); if (typeof p === 'object') for (const pair of p.pairs) pairs.set(pair.join('|'), pair); }
  const ownership = { label: 'last seven observed start days', unresolved: 0, by_offer: 0, by_request_work: 0, otherwise: 0, unknown: 0 };
  const nonCue: string[] = [];
  const rowsById = new Map<string, { id: number; entry_id: string; content: string; compact_summary: string | null; invalid_at: string | null }>();
  const ids = [...new Set([...pairs.values()].flatMap(p => [p[0], p[2]]))];
  if (ids.length) {
    const statement = db.prepare<{ id: number; entry_id: string; content: string; compact_summary: string | null; invalid_at: string | null }, string[]>(
      `SELECT id, entry_id, content, compact_summary, invalid_at FROM state_entries WHERE entry_id IN (${ids.map(() => '?').join(',')})`);
    try { for (const row of statement.all(...ids)) rowsById.set(row.entry_id, row); } finally { statement.finalize(); }
  }
  const citedRows = [...rowsById.values()].filter(row => row.invalid_at !== null);
  const routes = citedRows.length ? findReplacements(db, citedRows.map(row => row.id)) : new Map();
  for (const [unitId, field, citedId] of pairs.values()) {
    const unit = rowsById.get(unitId), cited = rowsById.get(citedId);
    if (!unit || !cited) { ownership.unknown++; continue; }
    const route = routes.get(cited.id);
    const stateClass: StateClass | null = !route ? null : !route.immediate ? 'retired' : !route.current ? 'replaced' : route.immediate.via === 'merge' ? 'merged' : 'superseded';
    // Classified on current text: a retired unit, or a cited entry current again, resolved the pointer otherwise.
    if (unit.invalid_at !== null || cited.invalid_at === null) { ownership.otherwise++; continue; }
    const text = field === 'summary' ? unit.compact_summary ?? '' : unit.content;
    const sentences = citingSentences(text, entryNumber(citedId), forms.name, forms.uuid);
    const cue = sentences.filter(s => OWNERSHIP_CUE.test(s));
    if (!cue.length) {
      if (sentences.length) { nonCue.push(`${forms.name}:${entryNumber(unitId)} → ${forms.name}:${entryNumber(citedId)}`); continue; }
      // The citation left the unit: the write that removed it, from the change history; an offer's receipt names it.
      const prefix = stateClass ? `cp104:stale:${entryNumber(citedId)}:${stateClass}:` : null;
      const record = prefix ? records.find(r => r.finding_id.startsWith(prefix) && r.finding_id.endsWith(`@${entryNumber(unitId)}`)) : undefined;
      const repair = record?.notes?.outcomes.findLast(o => o.repair);
      const removal = removingWrite(db, forms, unit.id, entryNumber(citedId), field, sinceMs);
      if (repair?.origin === 'offer' && (!removal || repair.repair!.history_id === removal)) ownership.by_offer++;
      else if (removal !== null || repair) ownership.by_request_work++;
      else ownership.unknown++;
      continue;
    }
    ownership.unresolved += cue.length;
  }
  // (d) cost signals: refetches of repaired units within 30 minutes by other sessions; writes beyond the item.
  // A database without the observation table reports the refetch count unknown, not zero.
  let refetches: number | 'unknown' = 0;
  try {
    for (const repair of repairs) {
      const fromMs = sqliteMs(repair.at);
      const ids = new Set([forms.canonical, forms.name, ...forms.prefixes].filter(Boolean).map(prefix => `${prefix}:${entryNumber(repair.entry)}`));
      const statement = db.prepare<{ payload_json: string; executor_session_id: string | null }, [number, number]>(
        `SELECT payload_json, executor_session_id FROM search_observations WHERE kind = 'fetch' AND started_at_ms >= ? AND started_at_ms <= ?`);
      try {
        for (const row of statement.all(fromMs, fromMs + REFETCH_WINDOW_MS)) {
          if (row.executor_session_id === repair.session) continue;
          try { if ((JSON.parse(row.payload_json).requested ?? []).some((q: any) => typeof q.canonical_id === 'string' && ids.has(q.canonical_id))) refetches = (refetches as number) + 1; }
          catch { /* skip */ }
        }
      } finally { statement.finalize(); }
    }
  } catch { refetches = 'unknown'; }
  // Writes attributed to an offer-origin state-manager session itself, in the window, to entries other than the item's
  // unit (the item's write and its summary write are the item). Request work the session did as its own is counted too:
  // the review audit separates it.
  // Audit C11: only the item's correcting write and a summary-only follow-up to the item's unit are the item.
  const offerSessions = new Map<string, { units: Set<number>; receipts: Set<number>; receiptsAt: string[] }>();
  for (const r of records) for (const o of r.notes?.outcomes ?? []) {
    if (o.origin !== 'offer' || sqliteMs(o.at) < sinceMs || r.state_entry_id === null) continue;
    if (!offerSessions.has(o.session)) offerSessions.set(o.session, { units: new Set(), receipts: new Set(), receiptsAt: [] });
    const s = offerSessions.get(o.session)!;
    s.units.add(r.state_entry_id);
    s.receiptsAt.push(o.at);
    if (o.repair) s.receipts.add(o.repair.history_id);
  }
  let beyond = 0;
  // CP-104 day-14 §4: the same writes split at each offer outcome's receipt (its recorded time, one-second precision).
  // After the session's last receipt is later reuse, never item work. At or before a receipt holds every item-phase
  // write, together with any earlier request work the session did as its own; with the host store, the bound narrows to
  // the receipt's own request turn (from the latest user message with non-synthetic text up to the receipt). The item
  // phase starts at the first optional item tool call, which these records cannot tell from request work, so it is
  // exact only when its bound is zero.
  const split = { later_reuse: 0, before_receipt: 0, before_receipt_in_turn: 0, turn_unknown_receipts: 0 };
  const beforeReceipt: string[] = [];
  const turnStart = (session: string, atMs: number): number | null => {
    if (!hostDb) return null;
    try {
      return once(hostDb).query<{ t: number | null }, [string, number]>(
        `SELECT MAX(m.time_created) AS t FROM message m WHERE m.session_id = ? AND m.time_created <= ? AND json_extract(m.data, '$.role') = 'user'
           AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text'
             AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0)`).get(session, atMs)?.t ?? null;
    } catch { return null; }
  };
  for (const [session, item] of offerSessions) {
    // Audit D6: the same write boundaries the tool binds (readWrites), not entry and second.
    const statement = db.prepare<{ state_entry_id: number }, [string, string]>(
      'SELECT DISTINCT state_entry_id FROM state_history WHERE session_id = ? AND created_at >= ?');
    let touched: number[];
    try { touched = statement.all(session, sqliteText(sinceMs)).map(row => row.state_entry_id); } finally { statement.finalize(); }
    const writes: Array<{ entry: number; ids: number[]; fields: Set<string>; at: string; history_id: number }> = [];
    for (const entry of touched) for (const w of readWrites(db, entry, sqliteText(sinceMs))) {
      if (w.session_id === session) writes.push({ entry, ids: w.ids, fields: new Set(w.fields.keys()), at: w.at, history_id: w.history_id });
    }
    // Each receipt's second and, from the host store, the start of its request turn (null: unknown).
    const windows = item.receiptsAt.map(at => {
      const ms = sqliteMs(at);
      const start = turnStart(session, ms + 999);
      if (start === null) split.turn_unknown_receipts++;
      return { ms, startMs: start };
    });
    const lastReceiptMs = Math.max(...windows.map(w => w.ms));
    for (const w of writes) {
      const receipt = w.ids.some(id => item.receipts.has(id));
      const summaryFollowUp = item.units.has(w.entry) && [...w.fields].every(f => f === 'compact_summary' || f === 'metadata');
      if (receipt || summaryFollowUp) continue;
      beyond++;
      const ms = sqliteMs(w.at);
      // A write in a receipt's own second may precede it, so it stays inside the item-phase bound.
      if (ms > lastReceiptMs) { split.later_reuse++; continue; }
      split.before_receipt++;
      beforeReceipt.push(`${forms.name}:${entryNumber(entryRowId(db, w.entry))} ${w.at} (history ${w.history_id}, session ${session})`);
      if (windows.some(r => ms <= r.ms && (r.startMs === null || ms + 999 >= r.startMs))) split.before_receipt_in_turn++;
    }
  }
  const itemBound = hostDb ? split.before_receipt_in_turn : split.before_receipt;
  // (d) own-attributed writes to item units: state-manager writes without caller attribution to a unit carrying a sampled
  // stale pointer when written, other than recorded item writes — wide content changes and retirements (review figure).
  const recordedHistory = new Set([...receipts.keys()].map(key => Number(key.slice(key.lastIndexOf('#') + 1))));
  const ownAttributed: string[] = [];
  for (const unitId of new Set([...pairs.values()].map(pair => pair[0]))) {
    const unit = rowsById.get(unitId);
    if (!unit) continue;
    const citedHere = [...new Set([...pairs.values()].filter(pair => pair[0] === unitId).map(pair => entryNumber(pair[2])))];
    for (const write of readWrites(db, unit.id, sqliteText(sinceMs))) {
      if (write.creation || !isSm(write.actor_id) || write.ids.some(id => recordedHistory.has(id))) continue;
      const retired = write.fields.has('invalid_at') && write.fields.get('invalid_at')!.new !== 'null';
      const content = write.fields.get('content');
      const wide = content ? wideContentWrite(db, content.old ?? '', content.new, citedHere, forms) : false;
      if (retired || wide) ownAttributed.push(`${forms.name}:${entryNumber(unitId)} ${write.at} ${retired ? 'retired' : wide === 'unresolved' ? 'content write, lineage target beyond 256-step width allowance' : 'wide content write'} (history ${write.history_id})`);
    }
  }
  // (e) misled ratings in the window and the governed writes to their entries within seven days (owner-audit candidates).
  const misledFollowups: string[] = [];
  try {
    const statement = db.prepare<{ id: number; entry_id: string; created_at: string }, [string]>(
      `SELECT e.id, e.entry_id, f.created_at FROM retrieval_feedback f JOIN state_entries e ON e.id = f.state_entry_id
        WHERE f.useful_score < 0.1 AND f.created_at >= ? AND ltrim(COALESCE(f.feedback_reason, ''), ' -') LIKE 'misled:%' ORDER BY f.created_at`);
    let rows: Array<{ id: number; entry_id: string; created_at: string }>;
    try { rows = statement.all(sqliteText(sinceMs)); } finally { statement.finalize(); }
    for (const row of rows) {
      const end = sqliteText(sqliteMs(row.created_at) + 7 * DAY_MS);
      const writes = readWrites(db, row.id, row.created_at).filter(w => w.at <= end);
      misledFollowups.push(`${forms.name}:${entryNumber(row.entry_id)} rated ${row.created_at}: ${writes.length} write(s) within 7 days${writes.length ? ` (history ${writes.map(w => w.history_id).join(', ')})` : ''}`);
    }
  } catch { misledFollowups.push('unknown: retrieval feedback unreadable'); }
  const latest = kept[0];
  const smSessions = (() => {
    const statement = db.prepare<{ id: string }, [string]>(`SELECT id FROM sessions WHERE started_at >= ? AND primary_agent LIKE '%state%manager%'`);
    try { return statement.all(sqliteText(sinceMs)).map(r => r.id); } finally { statement.finalize(); }
  })();
  return {
    items: { eligible: build.candidates.length, by_class: build.candidates.reduce<Record<string, number>>((a, c) => { a[c.kind] = (a[c.kind] ?? 0) + 1; return a; }, {}),
      unknown_by_cause: build.unknown, clipped: build.clipped, sample: build.sample, suspended: !!build.suspended },
    outcomes: { by_outcome: outcomes, by_diagnosis: diagnoses, by_origin: origins, deferrals, stuck, routed, routed_target_revised_since: routedRevised,
      verification, verification_by_origin: byOrigin, caller_attributed_repairs: callerAttributed.slice(-EXAMPLES) },
    ownership_pointers: ownership,
    cost: { refetches_within_30_minutes: refetches, writes_beyond_item_by_offer_sessions: beyond,
      offer_session_writes: {
        unit: "own-attributed writes in the window by offer-origin state-manager sessions, other than each item's receipt write and summary follow-up. proxy_total (= writes_beyond_item_by_offer_sessions) includes later work in a reused session, so it does not show item causation. A receipt is an offer outcome's recorded second; its request turn starts at the session's latest earlier user message with non-synthetic text. later_reuse: after the session's last receipt. before_receipt: at or before a receipt; before_receipt_in_turn: of those, inside that receipt's turn",
        proxy_total: beyond, later_reuse: split.later_reuse, before_receipt: split.before_receipt,
        before_receipt_in_turn: hostDb ? split.before_receipt_in_turn : 'unknown: no host session store',
        item_phase: itemBound === 0 ? 0 : `unknown: at most ${itemBound}; the item's first tool call is not recorded`,
        turn_unknown_receipts: split.turn_unknown_receipts,
        before_receipt_writes: listed(beforeReceipt),
      },
      own_attributed_item_unit_writes: listed(ownAttributed) },
    opportunity: { state_manager_sessions: smSessions.length, sessions_with_outcomes: smSessions.filter(s => outcomeSessions.has(s)).length,
      latest_sample_has_pointers: latest ? typeof samplePointers(latest) === 'object' : 'no sample' },
    switches: { repair_offers: repairOffers, suspended: !!build.suspended },
    audit_frame: {
      sessions_with_outcomes: smSessions.filter(s => outcomeSessions.has(s)).slice(-12),
      sessions_without_outcomes: smSessions.filter(s => !outcomeSessions.has(s)).slice(-6),
      no_change_on_cue_items: listed(noChangeOnCue), non_cue_redirects: nonCue.slice(0, 10),
      misled_followups: listed(misledFollowups),
    },
  };
}

export interface ConsoleDeps { readDb: Database; sessionDb?: Database | null; repairOffers?: boolean }

/** One project's console body. */
export function projectConsole(db: Database, deps: { sessionDb?: Database | null; repairOffers?: boolean | 'unknown' }, consoleDays: number, nowMs = Date.now()) {
  const forms = ownProjectForms(db);
  const sinceMs = nowMs - consoleDays * DAY_MS;
  const observations = readObservations(db, sinceMs);
  const parsed = parseStartFit(once(db).query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(START_FIT_KEY)?.value);
  const days = parsed.state === 'ok' ? parsed.record.days : [];
  const records = readRecords(db);
  const starts = startMetrics(db, days, sinceMs);
  const search = searchMetrics(observations.rows);
  const fetch = fetchMetrics(db, forms, observations.rows);
  const queue = queueHealth(db, forms, records, days, sinceMs, nowMs, deps.repairOffers ?? 'unknown', deps.sessionDb ?? null);
  // Audit F15: a written line names a real entry of this project.
  const exists = new Map<string, boolean>();
  const own = (ref: string) => {
    const m = /^(.+):([1-9][0-9]*)$/.exec(ref);
    if (!m || ![forms.name, forms.uuid, ...forms.prefixes].some(f => f && f.toLowerCase() === m[1].toLowerCase())) return false;
    if (!exists.has(m[2])) exists.set(m[2], entryByNumber(db, forms, m[2]) !== null);
    return exists.get(m[2])!;
  };
  const funnel = readFunnel({ db, hostDb: deps.sessionDb ?? null, sinceMs, ownEntry: own });
  const versions = observations.rows.reduce<Record<string, number>>((a, r) => { const k = `v${r.version}/${r.payload?.surface ?? 'native'}`; a[k] = (a[k] ?? 0) + 1; return a; }, {});
  const counters = { ...searchObservationProcessCounters };
  return {
    project: forms.name,
    headline: [
      `H-stale: ${typeof starts.h_stale === 'object' && 'held_cited_not_current' in starts.h_stale ? JSON.stringify((starts.h_stale as any).held_cited_not_current?.citations ?? (starts.h_stale as any).held_cited_not_current) : 'no sample'} marked citations in the latest start; redirects ${typeof starts.h_stale === 'object' && 'redirects' in starts.h_stale ? (starts.h_stale as any).redirects : 'unknown'}`,
      `H-size: status ${starts.h_size.days[0]?.status_tokens ?? 'unknown'} tokens at the latest sample`,
      `Q-empty: ${search.q_empty.count} of ${search.v2_searches} v2 searches (${search.q_empty.roots} roots); Q-hidden at risk ${search.q_hidden.rows_at_risk} rows, deferred ${search.q_hidden.deferred_rows}`,
      ...(search.lane.owl_searches ? [`Lane (unranked; in none of the figures above): ${search.lane.rows_delivered} rows delivered by ${search.lane.searches_delivering} of ${search.lane.owl_searches} OWL searches; selected but omitted ${search.lane.rows_omitted}`] : []),
      `F-stale: ${fetch.f_stale.requested_ids} requested IDs not current at fetch (${fetch.f_stale.roots} roots)`,
      `Queue: eligible ${queue.items.eligible}, routed ${queue.outcomes.routed}, stuck ${queue.outcomes.stuck}, offers ${queue.switches.suspended ? 'suspended' : queue.switches.repair_offers === false ? 'off' : queue.switches.repair_offers === true ? 'on' : 'unknown'}`,
      `SAMS check: written ${funnel.written ?? 'unknown'}, forwarded ${funnel.forwarded ?? 'unknown'}, recorded ${funnel.recorded} (${
        funnel.coverage.written === funnel.coverage.forwarded ? funnel.state : `written ${funnel.coverage.written}, forwarded ${funnel.coverage.forwarded}`})`,
    ],
    window_days: consoleDays,
    starts, search, fetch, queue, funnel, context: contextFigures(observations.rows),
    coverage: { observations: observations.missing ? 'unknown: this database has no search observation table' : 'read',
      observations_by_version_and_surface: versions, unreadable_observation_payloads: observations.unreadable,
      process_observation_losses: counters, start_samples_kept: days.length, records_unreadable: records.filter(r => r.raw).length },
  };
}

/** The first `max` UTF-8 bytes of a text, cut at a character boundary. */
export function clip(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  for (const ch of text) { if (Buffer.byteLength(out + ch, 'utf8') > max - 3) break; out += ch; }
  return out + '...';
}

/** Fit a body into `maxBytes` by trimming example lists last-first, then dropping detail to the headline. */
export function fitBody(body: Record<string, any>, maxBytes: number): Record<string, any> {
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (size(body) <= maxBytes) return body;
  const copy = JSON.parse(JSON.stringify(body));
  const lists: any[][] = [];
  // A review list ({ items, omitted }) counts what fitting removes from it in its own omitted figure (audit C11).
  const owners = new Map<any[], Record<string, any>>();
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value) && (key === 'examples' || key.endsWith('_redirects') || key.startsWith('sessions_') || key.endsWith('_items')
        || key === 'written' || key === 'not_forwarded' || key === 'caller_attributed_repairs' || key === 'days' || key === 'items')) {
        lists.push(value);
        if (key === 'items' && typeof node.omitted === 'number') owners.set(value, node);
      } else walk(value);
    }
  };
  walk(copy);
  let trimmed = 0;
  // Room for the trimmed count the result adds.
  const room = maxBytes - 32;
  while (size(copy) > room) {
    const longest = lists.reduce<any[] | null>((best, list) => (list.length && (!best || list.length > best.length) ? list : best), null);
    if (!longest) break;
    longest.pop(); trimmed++;
    const owner = owners.get(longest);
    if (owner) owner.omitted++;
  }
  if (size(copy) <= room) return { ...copy, examples_trimmed: trimmed };
  // Audit F12: the headline-only form is itself held to the budget (each line clipped, then lines dropped).
  const brief: Record<string, any> = { project: clip(String(body.project), 200), headline: (body.headline as string[] ?? []).map(line => clip(line, 300)),
    window_days: body.window_days, detail: 'omitted: over the output budget', examples_trimmed: trimmed };
  while (size(brief) > maxBytes && brief.headline.length) brief.headline.pop();
  return brief;
}
