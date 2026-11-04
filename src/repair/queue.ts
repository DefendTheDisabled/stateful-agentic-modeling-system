/**
 * CP-stm-104 §3.4–§3.5: the offer builder. It derives the repair queue from records SAMS already keeps — eligible L1
 * reports, and the ownership-cue stale pointers of the latest session-start sample — reads this loop's records for
 * the candidates only, and returns at most one item for a state-manager session's snapshot (or the suspension notice
 * while the harm stop holds). No search log, host or AI read; no negative predicate; bounded reads, a 150 ms stop.
 */
import type { Database } from 'bun:sqlite';
import { ownProjectForms, type OwnProjectForms } from '../core/citations.js';
import { findReplacements, type Replacement } from '../core/replacement.js';
import { START_FIT_KEY, parseStartFit, samplePointers } from '../injection/start-fit.js';
import { isActiveEntryType } from '../types.js';
import {
  itemNotice, reportedStaleBlock, reportedUnfindableBlock, stalePointerBlock, suspensionNotice,
} from '../plugin/finding-text.js';
import {
  COOL_DOWN_MS, STUCK_DEFERRALS, closureHolds, findingGeneration, parseNotes, recordState, type FindingNotes,
} from './findings.js';
import { OWNERSHIP_CUE, citingSentences, entryNumber, staleKey, unitRecordId, type StateClass } from './keys.js';
import { once } from '../console/sql.js';

export const REPORTS_LIMIT = 10;
/** Audit F2: the report rows stage 1 reads (oldest first); more are counted unknown (row_cap). */
export const MAX_REPORT_ROWS = 256;
export const MAX_UNITS = 32;
export const MAX_ITEMS = 48;
export const MAX_ROWS_PER_KEY = 32;
export const MAX_ROWS = 256;
export const BUILD_STOP_MS = 150;
export const HARM_WINDOW_MS = 14 * 24 * 3600 * 1000;
export const HARM_THRESHOLD = 2;
export const REUSE_MS = 5 * 60 * 1000;

export interface OfferCandidate {
  id: string; kind: 'reported-stale' | 'reported-unfindable' | 'stale-pointer'; evidenceAt: string; block: string;
}
export type UnknownCause = 'stopped' | 'lineage' | 'key_cap' | 'row_cap' | 'unreadable';
export interface QueueBuild {
  suspended: Array<{ entry: string; at: string }> | null;
  candidates: OfferCandidate[];
  /** Reports beyond REPORTS_LIMIT, items beyond MAX_ITEMS, and candidates whose suppression could not be settled. */
  clipped: { reports: number; items: number };
  unknown: Partial<Record<UnknownCause, number>>;
  sample: 'none' | 'absent' | 'unreadable' | 'read';
  elapsedMs: number;
}

const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const display = (forms: OwnProjectForms, entryId: string) => `${forms.name}:${entryNumber(entryId)}`;

interface UnitRow {
  id: number; entry_id: string; type: string; section: string | null; content: string; compact_summary: string | null;
  invalid_at: string | null; version: number; estimated_tokens: number | null; epistemic_status: string;
}
const UNIT_COLUMNS = 'id, entry_id, type, section, content, compact_summary, invalid_at, version, estimated_tokens, epistemic_status';

function readRows(db: Database, ids: readonly string[]): Map<string, UnitRow> {
  if (!ids.length) return new Map();
  const rows = once(db).query<UnitRow, string[]>(`SELECT ${UNIT_COLUMNS} FROM state_entries WHERE entry_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return new Map(rows.map(row => [row.entry_id, row]));
}

function stateClassOf(route: Replacement | undefined): StateClass | null {
  if (!route) return null;
  return !route.immediate ? 'retired' : !route.current ? 'replaced' : route.immediate.via === 'merge' ? 'merged' : 'superseded';
}

/** Build the queue for one project database. `now` and `clock` are injectable for tests. */
export function buildQueue(db: Database, options: { now?: number; clock?: () => number } = {}): QueueBuild {
  const clock = options.clock ?? (() => performance.now());
  const start = clock();
  const elapsed = () => clock() - start;
  const stop = () => elapsed() > BUILD_STOP_MS;
  const nowMs = options.now ?? Date.now();
  const forms = ownProjectForms(db);
  const result: QueueBuild = { suspended: null, candidates: [], clipped: { reports: 0, items: 0 }, unknown: {}, sample: 'none', elapsedMs: 0 };
  const unknown = (cause: UnknownCause, n = 1) => { result.unknown[cause] = (result.unknown[cause] ?? 0) + n; };
  const finish = () => { result.elapsedMs = elapsed(); return result; };

  // ── Stage 1: the harm stop, then eligible reports ──
  const harmCut = new Date(nowMs - HARM_WINDOW_MS).toISOString().replace('T', ' ').slice(0, 19);
  const recent = once(db).query<{ notes: string | null }, [string]>(
    `SELECT notes FROM validation_findings WHERE finding_id >= 'cp104:' AND finding_id < 'cp104;' AND resolved_at >= ?`,
  ).all(harmCut);
  const wide = new Map<number, { entry: string; at: string }>();
  for (const row of recent) {
    for (const outcome of parseNotes(row.notes)?.outcomes ?? []) {
      if (outcome.origin === 'offer' && outcome.repair?.write === 'wider' && sqliteMs(outcome.at) >= nowMs - HARM_WINDOW_MS) {
        wide.set(outcome.repair.history_id, { entry: outcome.repair.entry_id, at: outcome.at });
      }
    }
  }
  if (wide.size >= HARM_THRESHOLD) { result.suspended = [...wide.values()]; return finish(); }

  // Audit F2: a report is eligible only with a current target of an active type, judged before the limit. Rows whose
  // target is retired or gone are read no more (the join), so they cannot hold the allowance. Audit C9: rows whose own
  // notes say they can never be offered again until a director acts - routed, full, or stuck after three deferrals -
  // are excluded before the cap too; only rows in a lapsing cool-down still share it. Unreadable notes stay in, so the
  // JavaScript check below reports them. Audit D4: "routed" is the active route the notes store (routed_active, set by
  // every outcome as recordState computes it), not whether one ever happened; notes without the flag (a first record,
  // or a row this build did not write) fall back to whether a route was recorded.
  const reportRows = once(db).query<{ finding_id: string; state_entry_id: number; detected_at: string; detected_by_agent: string | null; notes: string | null } & { t: string }, [number, number]>(
    `SELECT f.finding_id, f.state_entry_id, f.detected_at, f.detected_by_agent, f.notes, e.type AS t FROM validation_findings f
       JOIN state_entries e ON e.id = f.state_entry_id AND e.invalid_at IS NULL
      WHERE f.finding_id >= 'cp104:l1:' AND f.finding_id < 'cp104:l1;' AND f.disposition IN ('open', 'deferred')
        AND NOT (json_valid(f.notes) AND (COALESCE(json_extract(f.notes, '$.routed_active'), json_extract(f.notes, '$.routed_at') IS NOT NULL) = 1
          OR json_extract(f.notes, '$.capacity') IS NOT NULL
          OR COALESCE(json_extract(f.notes, '$.deferrals_total'), 0) >= ?2))
      ORDER BY f.detected_at, f.id LIMIT ?1`,
  ).all(MAX_REPORT_ROWS + 1, STUCK_DEFERRALS);
  if (reportRows.length > MAX_REPORT_ROWS) { reportRows.length = MAX_REPORT_ROWS; unknown('row_cap'); }
  const eligibleReports = reportRows.filter(row => {
    if (!isActiveEntryType(row.t)) return false;
    const notes = parseNotes(row.notes);
    if (!notes) { unknown('unreadable'); return false; }
    const state = recordState(notes);
    if (state.full || state.routed) return false;
    if (!state.latest) return true;
    return state.latest.outcome === 'deferred' && state.deferrals < STUCK_DEFERRALS
      && nowMs - sqliteMs(state.latestDeferralAt!) >= COOL_DOWN_MS;
  });
  result.clipped.reports = Math.max(0, eligibleReports.length - REPORTS_LIMIT);
  const reports = eligibleReports.slice(0, REPORTS_LIMIT);
  const targetRows = new Map<number, UnitRow>();
  if (reports.length) {
    const pks = [...new Set(reports.map(row => row.state_entry_id))];
    for (const row of once(db).query<UnitRow, number[]>(`SELECT ${UNIT_COLUMNS} FROM state_entries WHERE id IN (${pks.map(() => '?').join(',')})`).all(...pks)) targetRows.set(row.id, row);
  }
  for (const row of reports) {
    const notes = parseNotes(row.notes)!;
    const target = targetRows.get(row.state_entry_id);
    if (!target) continue;
    const kind = (notes.evidence.kind as string) === 'unfindable' ? 'reported-unfindable' : 'reported-stale';
    const block = {
      reporter: (row.detected_by_agent ?? 'an agent').replace(/ \/ .*$/, ''), line: String(notes.evidence.line ?? ''),
      entry: display(forms, target.entry_id), type: target.type, tokens: target.estimated_tokens ?? 0,
      workingModel: target.type === 'working_model', status: target.section === 'project-status',
    };
    result.candidates.push({ id: row.finding_id, kind, evidenceAt: row.detected_at,
      block: kind === 'reported-unfindable' ? reportedUnfindableBlock(block) : reportedStaleBlock(block) });
  }
  if (stop()) { unknown('stopped'); return finish(); }

  // ── Stage 2: the latest sample's stale pointers ──
  const parsed = parseStartFit(once(db).query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(START_FIT_KEY)?.value);
  // Audit F1: the record keeps its days newest first (start-fit.ts recordStartFit).
  const latest = parsed.state === 'ok' ? parsed.record.days[0] ?? null : null;
  if (!latest) return finish();
  const pointers = samplePointers(latest);
  if (pointers === 'absent') { result.sample = 'absent'; return finish(); }
  if (pointers === 'unreadable') { result.sample = 'unreadable'; return finish(); }
  result.sample = 'read';
  if (!pointers.pairs.length || stop()) { if (stop()) unknown('stopped'); return finish(); }

  // ── Stage 3: units and cited entries, current state; derive and re-validate items ──
  const unitIds = [...new Set(pointers.pairs.map(pair => pair[0]))].slice(0, MAX_UNITS);
  const citedIds = [...new Set(pointers.pairs.filter(pair => unitIds.includes(pair[0])).map(pair => pair[2]))];
  const rows = readRows(db, [...unitIds, ...citedIds]);
  const invalidCited = citedIds.map(id => rows.get(id)).filter((row): row is UnitRow => !!row && row.invalid_at !== null);
  const routes = findReplacements(db, invalidCited.map(row => row.id), { shouldStop: stop });
  interface Pending { key: string; unit: UnitRow; cited: UnitRow; stateClass: StateClass; sentence: string; summaryField: boolean; current: string | null }
  const items: Pending[] = [];
  let beyond = 0;
  for (const [unitId, field, citedId] of pointers.pairs) {
    const unit = rows.get(unitId);
    const cited = rows.get(citedId);
    if (!unit || !cited || unit.invalid_at !== null || !isActiveEntryType(unit.type) || cited.invalid_at === null) continue;
    if (!routes.has(cited.id)) { unknown('lineage'); continue; }
    const route = routes.get(cited.id)!;
    const stateClass = stateClassOf(route);
    if (!stateClass) continue;
    // Not the unit's own predecessor or an entry merged into it.
    if (route.current && entryNumber(route.current) === entryNumber(unit.entry_id)) continue;
    const text = field === 'summary' ? unit.compact_summary ?? '' : unit.content;
    for (const sentence of citingSentences(text, entryNumber(cited.entry_id), forms.name, forms.uuid)) {
      if (!OWNERSHIP_CUE.test(sentence)) continue;
      if (items.length >= MAX_ITEMS) { beyond++; continue; }
      items.push({ key: staleKey(entryNumber(cited.entry_id), stateClass, sentence), unit, cited, stateClass, sentence,
        summaryField: field === 'summary', current: route.current });
    }
  }
  result.clipped.items = beyond;
  if (!items.length) return finish();
  if (stop()) { unknown('stopped', items.length); return finish(); }

  // ── Stage 4: this loop's records for the candidate keys, and the heads they need ──
  let rowBudget = MAX_ROWS;
  interface KeyRow { finding_id: string; state_entry_id: number | null; notes: FindingNotes | null; unreadable: boolean }
  const byKey = new Map<string, { rows: KeyRow[]; capped: boolean }>();
  const readKey = once(db).query<{ finding_id: string; state_entry_id: number | null; notes: string | null }, [string, string, number]>(
    `SELECT finding_id, state_entry_id, notes FROM validation_findings WHERE finding_id >= ? AND finding_id < ? ORDER BY id DESC LIMIT ?`);
  const readOwn = once(db).query<{ finding_id: string; state_entry_id: number | null; notes: string | null }, [string]>(
    'SELECT finding_id, state_entry_id, notes FROM validation_findings WHERE finding_id = ?');
  const asKeyRow = (row: { finding_id: string; state_entry_id: number | null; notes: string | null }): KeyRow =>
    ({ finding_id: row.finding_id, state_entry_id: row.state_entry_id, notes: parseNotes(row.notes), unreadable: !!row.notes && !parseNotes(row.notes) });
  // Audit F17: each candidate's own record by exact ID, whatever the key's other rows; those follow newest first.
  const ownRows = new Map<string, KeyRow | null>();
  for (const item of items) {
    if (stop()) break;
    const ownId = unitRecordId(item.key, entryNumber(item.unit.entry_id));
    if (ownRows.has(ownId)) continue;
    if (rowBudget <= 0) break;
    const own = readOwn.get(ownId);
    ownRows.set(ownId, own ? asKeyRow(own) : null);
    if (own) rowBudget--;
    if (byKey.has(item.key)) continue;
    const limit = Math.min(MAX_ROWS_PER_KEY + 1, rowBudget + 1);
    const got = rowBudget > 0 ? readKey.all(`${item.key}@`, `${item.key}A`, limit) : [];
    const capped = got.length > Math.min(MAX_ROWS_PER_KEY, rowBudget) || rowBudget <= 0;
    const kept = got.slice(0, Math.min(MAX_ROWS_PER_KEY, rowBudget));
    rowBudget -= kept.length;
    byKey.set(item.key, { capped, rows: kept.map(asKeyRow) });
  }
  // Heads: each recorded unit's current successor (suppression of successors) and each cited entry's (closures).
  const recordedUnitPks = [...new Set([...byKey.values()].flatMap(entry => entry.rows.map(row => row.state_entry_id)).filter((id): id is number => id !== null))];
  const unitHeads = recordedUnitPks.length ? findReplacements(db, recordedUnitPks, { shouldStop: stop }) : new Map<number, Replacement>();
  const recordedRows = recordedUnitPks.length
    ? new Map(once(db).query<{ id: number; entry_id: string; invalid_at: string | null }, number[]>(
      `SELECT id, entry_id, invalid_at FROM state_entries WHERE id IN (${recordedUnitPks.map(() => '?').join(',')})`).all(...recordedUnitPks).map(row => [row.id, row]))
    : new Map<number, { id: number; entry_id: string; invalid_at: string | null }>();
  const headOf = (pk: number): string | null | undefined => {
    const row = recordedRows.get(pk);
    if (!row) return null;
    if (row.invalid_at === null) return row.entry_id;
    return unitHeads.has(pk) ? unitHeads.get(pk)!.current : undefined;
  };

  for (const item of items) {
    const entry = byKey.get(item.key);
    const ownId = unitRecordId(item.key, entryNumber(item.unit.entry_id));
    if (!entry || !ownRows.has(ownId)) { unknown('stopped'); continue; }
    const ownRow = ownRows.get(ownId) ?? null;
    let suppressed = false, unsettled = false;
    let earlierRepairAt: string | null = null;
    for (const row of [...(ownRow ? [ownRow] : []), ...entry.rows.filter(r => r.finding_id !== ownId)]) {
      if (row.unreadable) { unsettled = true; continue; }
      const state = recordState(row.notes);
      const latest = state.latest;
      if (!latest) continue;
      const own = row.finding_id === ownId;
      const cooling = latest.outcome === 'deferred' && nowMs - sqliteMs(latest.at) < COOL_DOWN_MS;
      const stuck = state.deferrals >= STUCK_DEFERRALS || state.full;
      const unitScoped = state.routed || latest.outcome === 'owner_no_change' || cooling;
      if (own) {
        if (unitScoped || stuck) { suppressed = true; break; }
        if (latest.outcome === 'no_change') {
          if (closureHolds(latest, item.current, nowMs)) { suppressed = true; break; }
        }
        const repaired = [...(row.notes?.outcomes ?? [])].reverse().find(o => o.repair);
        if (repaired) earlierRepairAt = repaired.at;
        continue;
      }
      if (!unitScoped || row.state_entry_id === null) continue;
      const head = headOf(row.state_entry_id);
      if (head === undefined) { unsettled = true; continue; }
      if (head === item.unit.entry_id) { suppressed = true; break; }
    }
    if (suppressed) continue;
    if (unsettled) { unknown('lineage'); continue; }
    // A cap leaves the key's older rows unread; only a settling row read above could have decided the item.
    if (entry.capped) { unknown(rowBudget <= 0 ? 'row_cap' : 'key_cap'); continue; }
    result.candidates.push({
      id: ownId, kind: 'stale-pointer', evidenceAt: item.cited.invalid_at!,
      block: stalePointerBlock({
        unit: display(forms, item.unit.entry_id), type: item.unit.type, tokens: item.unit.estimated_tokens ?? 0, version: item.unit.version,
        cited: display(forms, item.cited.entry_id), stateClass: item.stateClass,
        current: item.current ? display(forms, item.current) : null,
        currentTokens: item.current ? rows.get(item.current)?.estimated_tokens ?? readRows(db, [item.current]).get(item.current)?.estimated_tokens ?? null : null,
        sentence: item.sentence.trim(), earlierRepairAt, workingModel: item.unit.type === 'working_model',
        status: item.unit.section === 'project-status', checked: /·\s*checked\b/.test(item.sentence), summaryField: item.summaryField,
      }),
    });
  }
  // Reports first (oldest first, already ordered), then stale pointers, oldest evidence first.
  const reported = result.candidates.filter(c => c.kind !== 'stale-pointer');
  const stale = result.candidates.filter(c => c.kind === 'stale-pointer').sort((a, b) => sqliteMs(a.evidenceAt) - sqliteMs(b.evidenceAt));
  result.candidates = [...reported, ...stale];
  return finish();
}

// ─── One item per session ─────────────────────────────────────────

const cache = new WeakMap<Database, { at: number; generation: number; build: QueueBuild }>();

/** FNV-1a over the session ID's UTF-16 code units; also rotates CP-stm-119's Maintenance notice. */
export function sessionHash(session: string): number {
  let h = 2166136261;
  for (let i = 0; i < session.length; i++) h = Math.imul(h ^ session.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/**
 * The notice for one state-manager session: the item at position hash(session) mod min(3, n) of the ordered queue, the
 * suspension notice while the harm stop holds, or null. Builds are reused for five minutes unless an outcome was
 * recorded in this process meanwhile.
 */
export function offerFor(db: Database, session: string, options: { now?: number } = {}): { notice: string; item: string | null } | null {
  const now = options.now ?? Date.now();
  const hit = cache.get(db);
  const build = hit && now - hit.at < REUSE_MS && hit.generation === findingGeneration ? hit.build : buildQueue(db, { now });
  if (!hit || hit.build !== build) cache.set(db, { at: now, generation: findingGeneration, build });
  if (build.suspended) return { notice: suspensionNotice(build.suspended), item: null };
  const n = build.candidates.length;
  if (!n) return null;
  const chosen = build.candidates[sessionHash(session) % Math.min(3, n)];
  return { notice: itemNotice(chosen.id, chosen.block), item: chosen.id };
}

/** Test seam: forget reused builds. */
export function resetOfferCache(db: Database): void { cache.delete(db); }
