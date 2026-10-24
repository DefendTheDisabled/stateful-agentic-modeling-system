/**
 * CP-stm-104 §3.6: the repair loop's shared record — a typed subpopulation of `validation_findings` (rows whose
 * `finding_id` begins `cp104:`, notes a JSON object with `"v": 1`), written only by `sams_finding`.
 *
 * Two actions: `record` (a forwarded SAMS check line, optionally settled in the same request) and `resolve` (an outcome
 * for an offered, recorded, deferred or routed item). Repairs are bound to the change history (CP-091), never to
 * process memory: an offer repair to a write attributed to the calling session — or, recorded with
 * `attribution: "caller"`, to a write in this session's lifetime that kept the caller's attribution; a request repair
 * to the calling session's or the forwarding director's attribution; an owner completion to the correcting write of
 * any session. Severity is fixed (medium or low) so `trg_validation_confidence_reduce` never fires. The tool never
 * edits entries.
 */
import type { Database } from 'bun:sqlite';
import { ownProjectForms, type OwnProjectForms } from '../core/citations.js';
import { findReplacements } from '../core/replacement.js';
import { FindingRefusedError } from '../errors.js';
import { computeObservedRevision } from '../injection/revision.js';
import { FINDING_CALLER_ATTRIBUTION_NOTE, FINDING_RECORD_FULL, findingRefusal } from '../plugin/finding-text.js';
import {
  FINDING_PREFIX, citingSentences, digest8, entryNumber, l1Key, normalizeLine, parseItem, splitSentences,
  unitRecordId, type L1Kind, type ParsedItem,
} from './keys.js';

export type Outcome = 'repaired' | 'no_change' | 'routed' | 'deferred' | 'owner_repaired' | 'owner_no_change';
export type Diagnosis = 'stale_pointer' | 'historical' | 'matching' | 'content' | 'structural' | 'no_defect' | 'insufficient_evidence';
export type Origin = 'request' | 'offer' | 'pass' | 'owner';
export type WriteWidth = 'field' | 'span' | 'wider';
export type Attribution = 'own' | 'caller' | 'director';

export interface RepairReceipt {
  entry_id: string; write: WriteWidth; history_id: number; observed_revision: string;
  attributed_session: string | null; attribution: Attribution;
}
export interface FindingOutcome {
  outcome: Outcome; diagnosis?: Diagnosis; reason: string; at: string; session: string; agent: string; origin: Origin;
  repair?: RepairReceipt; head_at_closure?: string | null;
  caller_request?: 'completed' | 'not_completed' | 'unknown'; tool_calls?: number;
}
export interface FindingNotes {
  v: 1; class: 'reported' | 'stale-pointer';
  evidence: Record<string, unknown>;
  forwarded_by?: { session: string | null; agent: string | null; raw: string };
  routed_at?: string;
  outcomes: FindingOutcome[];
  deferrals_total: number; closures_total: number;
  capacity?: { refused_at: string; needed_bytes: number };
}

export interface FindingArgs {
  action?: unknown; item?: unknown; kind?: unknown; entry_id?: unknown; line?: unknown;
  reported_by_agent?: unknown; reported_by_session?: unknown; forwarded_by?: unknown;
  outcome?: unknown; diagnosis?: unknown; reason?: unknown; repaired_entry?: unknown; trigger?: unknown;
  correction?: unknown; caller_request?: unknown; tool_calls?: unknown;
}
export interface FindingCaller { session_id: string; agent: string }
export interface FindingResult {
  finding_id: string; action: 'record' | 'resolve'; status: 'recorded' | 'appended' | 'unchanged';
  disposition: string; latest_outcome: Outcome | null; note?: string; repair?: RepairReceipt;
}

export const NOTES_CAP_BYTES = 8192;
export const NOTES_RESERVED_BYTES = 256;
export const KEPT_TRIMMED = 5;
export const COOL_DOWN_MS = 72 * 3600 * 1000;
export const CLOSURE_LAPSE_MS = 28 * 24 * 3600 * 1000;
export const STUCK_DEFERRALS = 3;
const MAX_REASON = 1024;
const MAX_LINE = 2048;

const OUTCOMES: readonly Outcome[] = ['repaired', 'no_change', 'routed', 'deferred', 'owner_repaired', 'owner_no_change'];
const DIAGNOSES: readonly Diagnosis[] = ['stale_pointer', 'historical', 'matching', 'content', 'structural', 'no_defect', 'insufficient_evidence'];

// ─── Small helpers ───────────────────────────────────────────────

const nowIso = (db: Database): string => db.query<{ now: string }, []>(`SELECT datetime('now') AS now`).get()!.now;
const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const str = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
const isStateManagerName = (name: string | null | undefined) => !!name && /state[-_]manager/i.test(name);

function refuse(reason: string, allowed: string): never {
  throw new FindingRefusedError(findingRefusal(reason, allowed));
}

export interface EntryRow {
  id: number; entry_id: string; type: string; title: string | null; content: string; compact_summary: string | null;
  tags: string | null; epistemic_status: string; invalid_at: string | null; version: number; estimated_tokens: number | null;
}
const ENTRY_COLUMNS = 'id, entry_id, type, title, content, compact_summary, tags, epistemic_status, invalid_at, version, estimated_tokens';

/** An own-project entry from a reference (`name:n`, `uuid:n` or `n`); null when the reference names another project. */
export function ownEntryByRef(db: Database, forms: OwnProjectForms, ref: string): EntryRow | null | 'foreign' {
  const match = /^(?:(.+):)?([1-9][0-9]*)$/.exec(ref.trim());
  if (!match) return null;
  const prefix = match[1];
  if (prefix !== undefined && ![forms.name, forms.uuid, ...forms.prefixes].some(form => form && form.toLowerCase() === prefix.toLowerCase())) return 'foreign';
  return entryByNumber(db, forms, match[2]);
}

export function entryByNumber(db: Database, forms: OwnProjectForms, number: string): EntryRow | null {
  for (const prefix of [forms.canonical, ...forms.prefixes]) {
    const row = db.query<EntryRow, [string]>(`SELECT ${ENTRY_COLUMNS} FROM state_entries WHERE entry_id = ?`).get(`${prefix}:${number}`);
    if (row) return row;
  }
  return null;
}

export const displayId = (forms: OwnProjectForms, entryId: string) => `${forms.name}:${entryNumber(entryId)}`;

// ─── Change history: write boundaries ────────────────────────────

export interface HistoryWrite {
  history_id: number; at: string; session_id: string | null; actor_id: string | null; entry_pk: number;
  fields: Map<string, { old: string | null; new: string }>;
}

/**
 * One entry's writes since `sinceAt` (inclusive), each the consecutive history rows that share one timestamp, session
 * and actor; `history_id` is the write's first row (what sams_update returns).
 */
export function readWrites(db: Database, entryPk: number, sinceAt: string | null): HistoryWrite[] {
  const rows = db.query<{ id: number; sequence_number: number; field_changed: string; old_value: string | null; new_value: string;
    actor_id: string | null; session_id: string | null; created_at: string }, [number, string | null]>(
    // History times are datetime('now') text; datetime(?2) brings an ISO evidence time to the same form.
    `SELECT id, sequence_number, field_changed, old_value, new_value, actor_id, session_id, created_at
       FROM state_history WHERE state_entry_id = ?1 AND (?2 IS NULL OR created_at >= datetime(?2)) ORDER BY sequence_number`,
  ).all(entryPk, sinceAt);
  const writes: HistoryWrite[] = [];
  let last: { seq: number; write: HistoryWrite } | null = null;
  for (const row of rows) {
    const continues = last && row.sequence_number === last.seq + 1 && row.created_at === last.write.at
      && row.session_id === last.write.session_id && row.actor_id === last.write.actor_id;
    if (!continues) {
      const write: HistoryWrite = { history_id: row.id, at: row.created_at, session_id: row.session_id, actor_id: row.actor_id, entry_pk: entryPk, fields: new Map() };
      writes.push(write);
      last = { seq: row.sequence_number, write };
    } else last!.seq = row.sequence_number;
    last!.write.fields.set(row.field_changed, { old: row.old_value, new: row.new_value });
  }
  return writes;
}

const decoded = (value: string | null | undefined): string => value === null || value === undefined || value === 'null' ? '' : value;

/** Fields a content repair may change as side effects of the edit itself (the summary rewrite and its metadata). */
const CONTENT_SIDE_FIELDS = new Set(['content', 'compact_summary', 'metadata']);
const MATCHING_FIELDS = new Set(['title', 'tags', 'metadata']);

/**
 * §3.6 write width from the history's old and new text: `span` when the only sentences removed are ones carrying the
 * item's citation (`citing`) and no more sentences were added than removed; otherwise `wider`. Fields beyond the
 * content's own side effects also make it `wider`.
 */
export function contentWidth(write: HistoryWrite, field: 'content' | 'compact_summary', citing: (sentence: string) => boolean): WriteWidth {
  for (const name of write.fields.keys()) if (!CONTENT_SIDE_FIELDS.has(name)) return 'wider';
  const change = write.fields.get(field);
  if (!change) return field === 'compact_summary' ? 'field' : 'wider';
  if (field === 'compact_summary' && !write.fields.has('content')) return 'field';
  const count = (list: string[]) => { const m = new Map<string, number>(); for (const s of list) m.set(s, (m.get(s) ?? 0) + 1); return m; };
  const before = count(splitSentences(decoded(change.old)));
  const after = count(splitSentences(decoded(change.new)));
  let removed = 0, added = 0;
  for (const [sentence, n] of before) {
    const lost = n - (after.get(sentence) ?? 0);
    if (lost > 0) { if (!citing(sentence)) return 'wider'; removed += lost; }
  }
  for (const [sentence, n] of after) { const gained = n - (before.get(sentence) ?? 0); if (gained > 0) added += gained; }
  return added <= Math.max(removed, 0) && (removed > 0 || added === 0) ? 'span' : 'wider';
}

// ─── Reading this CP's rows ──────────────────────────────────────

interface FindingRow {
  id: number; finding_id: string; state_entry_id: number | null; session_id: string | null; finding_type: string;
  severity: string; disposition: string; root_cause_code: string | null; detected_by_agent: string | null;
  corrected_by_agent: string | null; detected_at: string; resolved_at: string | null; notes: string | null;
}

export function parseNotes(raw: string | null): FindingNotes | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as FindingNotes;
    return value && value.v === 1 && Array.isArray(value.outcomes) ? value : null;
  } catch { return null; }
}

export function readFinding(db: Database, findingId: string): FindingRow | null {
  return db.query<FindingRow, [string]>('SELECT * FROM validation_findings WHERE finding_id = ?').get(findingId) ?? null;
}

// ─── Disposition and suppression ─────────────────────────────────

export function dispositionOf(latest: FindingOutcome | null): 'open' | 'corrected' | 'accepted' | 'deferred' | 'rejected' {
  if (!latest) return 'open';
  switch (latest.outcome) {
    case 'repaired': case 'owner_repaired': return 'corrected';
    case 'no_change': return 'rejected';
    case 'owner_no_change': return 'accepted';
    case 'routed': case 'deferred': return 'deferred';
  }
}

const findingTypeOf = (diagnosis: Diagnosis | undefined, settled: boolean): string =>
  !settled || !diagnosis ? 'other'
    : diagnosis === 'stale_pointer' || diagnosis === 'historical' ? 'citation_error'
      : diagnosis === 'content' ? 'factual_error' : 'other';
const severityOf = (type: string): 'medium' | 'low' => type === 'citation_error' || type === 'factual_error' ? 'medium' : 'low';

/** The record's latest outcome, routed flag and deferral count, as the builder and tool read them. */
export function recordState(notes: FindingNotes | null): {
  latest: FindingOutcome | null; routed: boolean; deferrals: number; latestDeferralAt: string | null; full: boolean;
} {
  const outcomes = notes?.outcomes ?? [];
  const latest = outcomes.at(-1) ?? null;
  const routedIndex = outcomes.findLastIndex(o => o.outcome === 'routed');
  const ownerAfter = routedIndex >= 0 && outcomes.slice(routedIndex + 1).some(o => o.outcome === 'owner_repaired' || o.outcome === 'owner_no_change');
  const deferrals = notes?.deferrals_total ?? outcomes.filter(o => o.outcome === 'deferred').length;
  const latestDeferral = [...outcomes].reverse().find(o => o.outcome === 'deferred');
  return { latest, routed: routedIndex >= 0 && !ownerAfter, deferrals, latestDeferralAt: latestDeferral?.at ?? null, full: !!notes?.capacity };
}

/** Whether a `no_change` closure still suppresses its unit: same head, younger than 28 days. */
export function closureHolds(outcome: FindingOutcome, currentHead: string | null, nowMs: number): boolean {
  if (outcome.outcome !== 'no_change') return false;
  if (nowMs - sqliteMs(outcome.at) >= CLOSURE_LAPSE_MS) return false;
  return (outcome.head_at_closure ?? null) === currentHead;
}

// ─── Notes: append with the cap ──────────────────────────────────

function trimmed(notes: FindingNotes): FindingNotes {
  const keep = (kind: Outcome) => {
    const indexes = notes.outcomes.map((o, i) => (o.outcome === kind ? i : -1)).filter(i => i >= 0);
    return new Set(indexes.slice(0, Math.max(0, indexes.length - KEPT_TRIMMED)));
  };
  const drop = new Set([...keep('deferred'), ...keep('no_change')]);
  return drop.size ? { ...notes, outcomes: notes.outcomes.filter((_, i) => !drop.has(i)) } : notes;
}

const notesBytes = (notes: FindingNotes) => Buffer.byteLength(JSON.stringify(notes), 'utf8');

/** The notes after appending, or a capacity marker when even the trimmed record would exceed the cap. */
function appendOutcome(notes: FindingNotes, outcome: FindingOutcome, at: string): { notes: FindingNotes; full: boolean } {
  const next: FindingNotes = {
    ...notes, outcomes: [...notes.outcomes, outcome],
    deferrals_total: notes.deferrals_total + (outcome.outcome === 'deferred' ? 1 : 0),
    closures_total: notes.closures_total + (outcome.outcome === 'no_change' ? 1 : 0),
    ...(outcome.outcome === 'routed' ? { routed_at: at } : {}),
  };
  const fitted = trimmed(next);
  if (notesBytes(fitted) <= NOTES_CAP_BYTES - NOTES_RESERVED_BYTES) return { notes: fitted, full: false };
  return { notes: { ...notes, capacity: { refused_at: at, needed_bytes: notesBytes(fitted) } }, full: true };
}

// ─── Qualifying writes ───────────────────────────────────────────

interface Qualifier { write: HistoryWrite; entry: EntryRow; width: WriteWidth }

/**
 * Writes to `entry` (or reached through `repairedEntry`) after `sinceAt` whose changed field matches the diagnosis
 * and, for a stale pointer, leave the keyed sentence free of the citation.
 */
function qualifyingWrites(db: Database, forms: OwnProjectForms, entry: EntryRow, sinceAt: string | null, diagnosis: Diagnosis,
  item: ParsedItem | null, field: 'content' | 'compact_summary'): Qualifier[] {
  const out: Qualifier[] = [];
  for (const write of readWrites(db, entry.id, sinceAt)) {
    if (diagnosis === 'matching') {
      if (!write.fields.has('title') && !write.fields.has('tags')) continue;
      const beyond = [...write.fields.keys()].some(name => !MATCHING_FIELDS.has(name));
      out.push({ write, entry, width: beyond ? 'wider' : 'field' });
      continue;
    }
    const change = write.fields.get(field) ?? (field === 'compact_summary' ? undefined : write.fields.get('content'));
    if (!change) continue;
    if (diagnosis === 'stale_pointer' && item?.kind === 'stale') {
      const carries = citingSentences(decoded(change.new), item.cited!, forms.name, forms.uuid).some(s => digest8(s) === item.digest);
      if (carries) continue;
      const width = contentWidth(write, field, sentence => citingSentences(sentence, item.cited!, forms.name, forms.uuid).length > 0);
      out.push({ write, entry, width });
      continue;
    }
    // Reported items and content corrections: a content write; width judged on one changed sentence each way.
    const width = contentWidth(write, 'content', () => true) === 'wider' ? 'wider' : 'span';
    out.push({ write, entry, width: diagnosis === 'stale_pointer' ? narrowOrWider(write) : width });
  }
  return out;
}

function narrowOrWider(write: HistoryWrite): WriteWidth {
  for (const name of write.fields.keys()) if (!CONTENT_SIDE_FIELDS.has(name)) return 'wider';
  const change = write.fields.get('content');
  if (!change) return 'wider';
  const before = new Set(splitSentences(decoded(change.old)));
  const after = new Set(splitSentences(decoded(change.new)));
  const removed = [...before].filter(s => !after.has(s)).length;
  const added = [...after].filter(s => !before.has(s)).length;
  return removed <= 1 && added <= 1 ? 'span' : 'wider';
}

/** The current successor of an entry (itself when current), or null when it has none or cannot be resolved. */
function currentOf(db: Database, entry: EntryRow): string | null {
  if (entry.invalid_at === null) return entry.entry_id;
  return findReplacements(db, [entry.id]).get(entry.id)?.current ?? null;
}

function sessionStartedAt(db: Database, session: string): string | null {
  // Normalized to the history's own form (UTC, second precision) so the two compare as text.
  return db.query<{ started_at: string | null }, [string]>('SELECT datetime(started_at) AS started_at FROM sessions WHERE id = ?').get(session)?.started_at ?? null;
}

// ─── Allowed pairs ───────────────────────────────────────────────

const PAIRS = {
  record: [['repaired', ['content', 'stale_pointer', 'matching']], ['no_change', ['no_defect', 'insufficient_evidence']]],
  offered: [['repaired', ['stale_pointer', 'matching']], ['no_change', ['historical', 'no_defect', 'insufficient_evidence']],
    ['routed', ['stale_pointer', 'content', 'structural', 'matching']], ['deferred', []]],
} as const;
const pairsText = (pairs: ReadonlyArray<readonly [string, readonly string[]]>) =>
  pairs.map(([o, d]) => d.length ? `${o} (${d.join(', ')})` : o).join('; ');

// ─── record ──────────────────────────────────────────────────────

export function executeFinding(db: Database, args: FindingArgs, caller: FindingCaller): FindingResult {
  const action = str(args.action);
  if (action === 'record') return recordLine(db, args, caller);
  if (action === 'resolve') return resolveItem(db, args, caller);
  return refuse('action must be record or resolve', 'record; resolve');
}

function parseForwarder(raw: unknown): FindingNotes['forwarded_by'] | undefined {
  const text = str(raw);
  if (!text) return undefined;
  const session = /\bses_[A-Za-z0-9]+/.exec(text)?.[0] ?? null;
  const agent = text.replace(session ?? '', '').replace(/[\/,;|]/g, ' ').trim() || null;
  return { session, agent, raw: text };
}

function recordLine(db: Database, args: FindingArgs, caller: FindingCaller): FindingResult {
  const forms = ownProjectForms(db);
  const kind = str(args.kind) as L1Kind | undefined;
  if (kind !== 'stale' && kind !== 'unfindable') refuse('kind must be stale or unfindable (a misled line is a rating)', 'record with kind stale or unfindable');
  const line = str(args.line);
  if (!line) refuse('line is required', 'record with the line from its kind to its end');
  if (line.length > MAX_LINE) refuse('line is longer than 2 KB', 'record with the line from its kind to its end');
  const reporterAgent = str(args.reported_by_agent), reporterSession = str(args.reported_by_session);
  if (!reporterAgent || !reporterSession) refuse('reported_by_agent and reported_by_session are required', 'record with who wrote the line');
  const ref = str(args.entry_id);
  if (!ref) refuse('entry_id is required', 'record with this project\'s entry');
  const target = ownEntryByRef(db, forms, ref);
  if (target === 'foreign') refuse('the entry is another project\'s; record nothing, and correct it with target_project or report it to your director', 'this project\'s entries only');
  if (!target) refuse(`entry ${ref} was not found in this project`, 'record with this project\'s entry');
  const reason = str(args.reason);
  if (reason && reason.length > MAX_REASON) refuse('reason is longer than 1 KB', 'a shorter reason');
  const normalized = normalizeLine(line);
  const key = l1Key(kind, entryNumber(target.entry_id), normalized);
  const forwarder = parseForwarder(args.forwarded_by);
  const settlement = settlementFrom(args);

  return inTransaction(db, () => {
    const at = nowIso(db);
    const existing = readFinding(db, key);
    if (existing) {
      const notes = parseNotes(existing.notes);
      const state = recordState(notes);
      // A forwarded retry deduplicates; an unsettled record completed by this request appends its settlement.
      if (!settlement || state.latest || !notes) return unchanged(existing, 'record', notes);
      const outcome = settleRecord(db, forms, target, key, settlement, caller, forwarder ?? notes.forwarded_by, reporterSession, existing.detected_at, at, args);
      return writeOutcome(db, existing, notes, outcome, caller, at, 'record');
    }
    // A report must still name a current entry, unless this request already superseded it and names the successor.
    if (target.invalid_at !== null) {
      const repaired = str(args.repaired_entry) ? ownEntryByRef(db, forms, str(args.repaired_entry)!) : null;
      if (!repaired || repaired === 'foreign' || currentOf(db, target) !== repaired.entry_id) {
        refuse(`entry ${ref} is no longer current`, 'record against the current entry, or give repaired_entry as its current successor with a repaired outcome');
      }
    }
    const notes: FindingNotes = {
      v: 1, class: 'reported', evidence: { kind, line: normalized, entry: target.entry_id },
      ...(forwarder ? { forwarded_by: forwarder } : {}), outcomes: [], deferrals_total: 0, closures_total: 0,
    };
    let outcome: FindingOutcome | null = null;
    if (settlement) outcome = settleRecord(db, forms, target, key, settlement, caller, forwarder, reporterSession, null, at, args);
    const finalNotes = outcome ? appendOutcome(notes, outcome, at).notes : notes;
    const type = findingTypeOf(outcome?.diagnosis, !!outcome);
    db.query(`INSERT INTO validation_findings (finding_id, state_entry_id, session_id, finding_type, severity, disposition,
        root_cause_code, detected_by_agent, corrected_by_agent, detected_at, resolved_at, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      key, target.id, reporterSession, type, severityOf(type), dispositionOf(outcome),
      outcome?.diagnosis ?? null, `${reporterAgent} / ${reporterSession}`,
      outcome ? `${caller.agent} / ${caller.session_id}` : null, at, outcome ? at : null, JSON.stringify(finalNotes));
    audit(db, caller, 'INSERT', key, args);
    return { finding_id: key, action: 'record', status: 'recorded', disposition: dispositionOf(outcome), latest_outcome: outcome?.outcome ?? null,
      ...(outcome?.repair ? { repair: outcome.repair } : {}) };
  });
}

interface Settlement { outcome: Outcome; diagnosis?: Diagnosis; reason: string }
function settlementFrom(args: FindingArgs): Settlement | null {
  const outcome = str(args.outcome) as Outcome | undefined;
  if (!outcome) return null;
  if (!OUTCOMES.includes(outcome)) refuse(`outcome ${outcome} is not one of ${OUTCOMES.join(', ')}`, pairsText(PAIRS.offered));
  const diagnosis = str(args.diagnosis) as Diagnosis | undefined;
  if (diagnosis && !DIAGNOSES.includes(diagnosis)) refuse(`diagnosis ${diagnosis} is not one of ${DIAGNOSES.join(', ')}`, pairsText(PAIRS.offered));
  const reason = str(args.reason);
  if (!reason) refuse('a reason is required', pairsText(PAIRS.offered));
  if (reason.length > MAX_REASON) refuse('reason is longer than 1 KB', pairsText(PAIRS.offered));
  return { outcome, diagnosis, reason };
}

function settleRecord(db: Database, forms: OwnProjectForms, target: EntryRow, key: string, s: Settlement, caller: FindingCaller,
  forwarder: FindingNotes['forwarded_by'] | undefined, reporterSession: string, detectedAt: string | null, at: string, args: FindingArgs): FindingOutcome {
  const allowed = PAIRS.record.find(([o]) => o === s.outcome);
  if (!allowed || !s.diagnosis || !(allowed[1] as readonly string[]).includes(s.diagnosis)) {
    refuse(`${s.outcome}${s.diagnosis ? ` with ${s.diagnosis}` : ''} is not a settlement of a recorded line`, pairsText(PAIRS.record));
  }
  const base: FindingOutcome = { outcome: s.outcome, diagnosis: s.diagnosis, reason: s.reason, at, session: caller.session_id, agent: caller.agent, origin: 'request', ...extras(args) };
  if (s.outcome !== 'repaired') return base;
  // The request's own authority: this session's writes, or the forwarding director's (the reporter when none is named).
  const bound = new Set([caller.session_id, forwarder?.session ?? reporterSession].filter(Boolean) as string[]);
  const repair = bindRequestRepair(db, forms, target, s.diagnosis!, bound, detectedAt, args, caller);
  return { ...base, repair };
}

function bindRequestRepair(db: Database, forms: OwnProjectForms, target: EntryRow, diagnosis: Diagnosis, bound: Set<string>,
  sinceAt: string | null, args: FindingArgs, caller: FindingCaller): RepairReceipt {
  const entries = [target];
  const repairedRef = str(args.repaired_entry);
  if (repairedRef) {
    const repaired = ownEntryByRef(db, forms, repairedRef);
    if (!repaired || repaired === 'foreign') refuse(`repaired_entry ${repairedRef} was not found in this project`, 'repaired_entry as the target or its current successor');
    if (repaired.entry_id !== target.entry_id && currentOf(db, target) !== repaired.entry_id) {
      refuse(`${repairedRef} is not the current successor of ${displayId(forms, target.entry_id)}`, 'repaired_entry as the target or its current successor');
    }
    if (repaired.entry_id !== target.entry_id) entries.push(repaired);
  }
  const candidates = entries.flatMap(entry => qualifyingWrites(db, forms, entry, sinceAt, diagnosis, null, 'content'))
    .filter(q => q.write.session_id !== null && bound.has(q.write.session_id));
  const chosen = choose(candidates, args, `no write by this session or the forwarding director to ${displayId(forms, target.entry_id)} changed the field a ${diagnosis} repair changes`);
  return receipt(db, forms, chosen, chosen.write.session_id === caller.session_id ? 'own' : 'director');
}

function choose(candidates: Qualifier[], args: FindingArgs, none: string): Qualifier {
  const correction = str(args.correction);
  if (correction) {
    const match = candidates.find(q => String(q.write.history_id) === correction || q.entry.entry_id === correction
      || entryNumber(q.entry.entry_id) === entryNumber(correction));
    if (!match) refuse(`no qualifying write matches correction ${correction}`, 'a correction naming a qualifying write');
    return match;
  }
  if (candidates.length === 0) refuse(none, 'a repair bound to a write that changed the field the diagnosis names');
  if (candidates.length > 1) refuse(`${candidates.length} writes qualify; name one with correction`, 'correction: the history_id an update returned, or the new entry\'s ID');
  return candidates[0];
}

function receipt(db: Database, forms: OwnProjectForms, q: Qualifier, attribution: Attribution): RepairReceipt {
  const current = db.query<EntryRow, [number]>(`SELECT ${ENTRY_COLUMNS} FROM state_entries WHERE id = ?`).get(q.entry.id)!;
  return {
    entry_id: displayId(forms, current.entry_id), write: q.width, history_id: q.write.history_id,
    observed_revision: computeObservedRevision(current.content, current.epistemic_status, current.invalid_at),
    attributed_session: q.write.session_id, attribution,
  };
}

const extras = (args: FindingArgs): Partial<FindingOutcome> => {
  const callerRequest = str(args.caller_request);
  const toolCalls = typeof args.tool_calls === 'number' && Number.isSafeInteger(args.tool_calls) && args.tool_calls >= 0 ? args.tool_calls : undefined;
  return {
    ...(callerRequest === 'completed' || callerRequest === 'not_completed' || callerRequest === 'unknown' ? { caller_request: callerRequest } : {}),
    ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
  };
};

// ─── resolve ─────────────────────────────────────────────────────

function resolveItem(db: Database, args: FindingArgs, caller: FindingCaller): FindingResult {
  const forms = ownProjectForms(db);
  const itemText = str(args.item);
  if (!itemText) refuse('item is required', 'the item as the offer or console names it');
  const item = parseItem(itemText);
  if (!item) refuse(`${itemText} is not an item of this loop`, 'an L1 key, or <key>@<unit> for a stale pointer');
  const s = settlementFrom(args);
  if (!s) refuse('outcome is required', pairsText(PAIRS.offered));
  const trigger = str(args.trigger);
  const isOwner = s.outcome === 'owner_repaired' || s.outcome === 'owner_no_change';
  if (!isOwner && trigger !== 'notice' && trigger !== 'request') refuse('trigger must be notice or request', 'trigger notice (taken up from your instructions) or request (your caller asked)');
  const recordId = item.kind === 'stale' ? unitRecordId(item.key, item.unit!) : item.key;
  const targetNumber = item.kind === 'stale' ? item.unit! : item.target!;
  const target = entryByNumber(db, forms, targetNumber);
  if (!target) refuse(`entry ${forms.name}:${targetNumber} was not found in this project`, 'an item of this project');

  return inTransaction(db, () => {
    const at = nowIso(db);
    const existing = readFinding(db, recordId);
    if (item.kind === 'l1' && !existing) refuse(`no record ${recordId}; record the line first`, 'resolve a recorded line');
    const notes: FindingNotes = parseNotes(existing?.notes ?? null) ?? {
      v: 1, class: 'stale-pointer', evidence: staleEvidence(db, forms, item, target), outcomes: [], deferrals_total: 0, closures_total: 0,
    };
    if (existing && existing.notes && !parseNotes(existing.notes)) refuse('the record\'s notes are unreadable', 'a director-commissioned pass');
    const state = recordState(notes);
    if (state.full) refuse(FINDING_RECORD_FULL, 'nothing more until a director-commissioned pass');

    // Routed records admit only owner completions; owner_no_change is terminal for its unit.
    if (state.routed && !isOwner) return unchanged(existing!, 'resolve', notes);
    if (isOwner && !state.routed) refuse('the item is not routed', pairsText(PAIRS.offered));
    if (state.latest?.outcome === 'owner_no_change') return unchanged(existing!, 'resolve', notes);
    if (!isOwner) {
      const allowed = PAIRS.offered.find(([o]) => o === s.outcome);
      if (!allowed || (s.outcome !== 'deferred' && (!s.diagnosis || !(allowed[1] as readonly string[]).includes(s.diagnosis)))) {
        refuse(`${s.outcome}${s.diagnosis ? ` with ${s.diagnosis}` : ''} is not allowed for this item`, pairsText(PAIRS.offered));
      }
    } else {
      const routedDiagnosis = [...notes.outcomes].reverse().find(o => o.outcome === 'routed')?.diagnosis;
      if (s.diagnosis && routedDiagnosis && s.diagnosis !== routedDiagnosis) refuse(`an owner completion keeps the routed diagnosis ${routedDiagnosis}`, `${s.outcome} (${routedDiagnosis})`);
    }

    const origin: Origin = isOwner ? 'owner' : trigger === 'notice' ? 'offer' : 'pass';
    const outcome: FindingOutcome = { outcome: s.outcome, ...(s.diagnosis ? { diagnosis: s.diagnosis } : {}), reason: s.reason,
      at, session: caller.session_id, agent: caller.agent, origin, ...extras(args) };
    let note: string | undefined;

    if (s.outcome === 'deferred') {
      const own = state.latest?.outcome === 'deferred' && state.latest.session === caller.session_id
        && sqliteMs(at) - sqliteMs(state.latest.at) < COOL_DOWN_MS;
      if (own) return unchanged(existing!, 'resolve', notes);
    }
    if (s.outcome === 'no_change' && item.kind === 'stale') {
      const head = citedHead(db, forms, item.cited!);
      if (state.latest && closureHolds(state.latest, head, sqliteMs(at))) return unchanged(existing!, 'resolve', notes);
      outcome.head_at_closure = head;
    }
    if (s.outcome !== 'repaired' && s.outcome !== 'owner_repaired' && item.kind === 'stale' && target.invalid_at === null) {
      // An outcome other than a repair must concern a sentence the unit still carries.
      const field = (notes.evidence.field as string | undefined) === 'summary' ? decoded(target.compact_summary) : target.content;
      if (!citingSentences(field, item.cited!, forms.name, forms.uuid).some(sentence => digest8(sentence) === item.digest)) {
        refuse('the unit no longer carries this sentence; nothing to record', 'nothing: the item no longer applies');
      }
    }
    if (s.outcome === 'repaired' || s.outcome === 'owner_repaired') {
      const bound = bindResolveRepair(db, forms, item, target, notes, s.diagnosis ?? ([...notes.outcomes].reverse().find(o => o.outcome === 'routed')?.diagnosis as Diagnosis),
        origin, caller, args);
      // Event idempotence: a receipt already on the record returns its outcome, from any session.
      if (notes.outcomes.some(o => o.repair && o.repair.history_id === bound.repair.history_id)) return unchanged(existing!, 'resolve', notes);
      outcome.repair = bound.repair;
      if (bound.repair.attribution === 'caller') note = FINDING_CALLER_ATTRIBUTION_NOTE;
    }
    if (!existing) {
      const appended = appendOutcome(notes, outcome, at);
      const type = findingTypeOf(outcome.diagnosis, true);
      db.query(`INSERT INTO validation_findings (finding_id, state_entry_id, session_id, finding_type, severity, disposition,
          root_cause_code, detected_by_agent, corrected_by_agent, detected_at, resolved_at, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        recordId, target.id, caller.session_id, type, severityOf(type), dispositionOf(outcome), outcome.diagnosis ?? null,
        'sams', `${caller.agent} / ${caller.session_id}`, at, at, JSON.stringify(appended.notes));
      audit(db, caller, 'INSERT', recordId, args);
      return { finding_id: recordId, action: 'resolve', status: 'recorded', disposition: dispositionOf(outcome), latest_outcome: outcome.outcome,
        ...(note ? { note } : {}), ...(outcome.repair ? { repair: outcome.repair } : {}) };
    }
    const result = writeOutcome(db, existing, notes, outcome, caller, at, 'resolve');
    return { ...result, ...(note ? { note } : {}) };
  });
}

function staleEvidence(db: Database, forms: OwnProjectForms, item: ParsedItem, unit: EntryRow): Record<string, unknown> {
  const inContent = citingSentences(unit.content, item.cited!, forms.name, forms.uuid).find(s => digest8(s) === item.digest);
  const inSummary = inContent ? undefined : citingSentences(decoded(unit.compact_summary), item.cited!, forms.name, forms.uuid).find(s => digest8(s) === item.digest);
  return { unit: unit.entry_id, field: inSummary ? 'summary' : 'content', sentence: inContent ?? inSummary ?? null,
    cited: `${forms.canonical}:${item.cited}`, state: item.stateClass };
}

function citedHead(db: Database, forms: OwnProjectForms, cited: string): string | null {
  const row = entryByNumber(db, forms, cited);
  return row ? currentOf(db, row) : null;
}

function bindResolveRepair(db: Database, forms: OwnProjectForms, item: ParsedItem, target: EntryRow, notes: FindingNotes,
  diagnosis: Diagnosis, origin: Origin, caller: FindingCaller, args: FindingArgs): { repair: RepairReceipt } {
  const field = notes.evidence.field === 'summary' ? 'compact_summary' : 'content';
  const lastRepairAt = [...notes.outcomes].reverse().find(o => o.repair)?.at ?? null;
  const citedRow = item.kind === 'stale' ? entryByNumber(db, forms, item.cited!) : null;
  const evidenceAt = lastRepairAt ?? (item.kind === 'stale' ? citedRow?.invalid_at ?? null : null);
  if (origin === 'owner') {
    const routedAt = notes.routed_at ?? null;
    const repairedRef = str(args.repaired_entry);
    let entry = target;
    if (repairedRef) {
      const repaired = ownEntryByRef(db, forms, repairedRef);
      if (!repaired || repaired === 'foreign') refuse(`repaired_entry ${repairedRef} was not found in this project`, 'repaired_entry as the target or its current successor');
      if (repaired.entry_id !== target.entry_id && currentOf(db, target) !== repaired.entry_id) refuse(`${repairedRef} is not the current successor of the routed entry`, 'repaired_entry as the target or its current successor');
      entry = repaired;
    }
    if (item.kind === 'stale') {
      const text = field === 'compact_summary' ? decoded(entry.compact_summary) : entry.content;
      if (citingSentences(text, item.cited!, forms.name, forms.uuid).some(s => digest8(s) === item.digest)) refuse('the routed sentence still carries the citation', 'owner_repaired once the citation is gone; or owner_no_change');
    }
    const candidates = qualifyingWrites(db, forms, entry, routedAt, item.kind === 'stale' ? 'stale_pointer' : diagnosis, item.kind === 'stale' ? item : null, field);
    const all = entry.entry_id !== target.entry_id && candidates.length === 0
      ? readWrites(db, entry.id, routedAt).map(write => ({ write, entry, width: 'wider' as WriteWidth })) : candidates;
    const chosen = choose(all, args, 'no governed write to that entry after the routing changed it');
    return { repair: receipt(db, forms, chosen, chosen.write.session_id === caller.session_id ? 'own' : 'director') };
  }
  if (item.kind === 'stale' && target.invalid_at !== null) refuse('the unit was superseded or retired; an offered repair is an in-place update of the unit', 'no_change, routed or deferred; a successor\'s correction is an owner completion');
  const candidates = qualifyingWrites(db, forms, target, evidenceAt, diagnosis, item.kind === 'stale' ? item : null, field);
  if (origin === 'pass') {
    const bound = candidates.filter(q => q.write.session_id !== null && (q.write.session_id === caller.session_id || !isStateManagerName(q.write.actor_id)));
    const chosen = choose(bound, args, `no write by this session or its director to ${displayId(forms, target.entry_id)} changed the field a ${diagnosis} repair changes`);
    return { repair: receipt(db, forms, chosen, chosen.write.session_id === caller.session_id ? 'own' : 'director') };
  }
  // Offer repair: the calling session's own write; else a write in this session's lifetime that kept the caller's attribution.
  const own = candidates.filter(q => q.write.session_id === caller.session_id);
  if (own.length || str(args.correction)) {
    const pool = own.length ? own : candidates;
    const chosen = choose(pool, args, `no write by this session to ${displayId(forms, target.entry_id)} changed the field a ${diagnosis} repair changes`);
    return { repair: receipt(db, forms, chosen, chosen.write.session_id === caller.session_id ? 'own' : 'caller') };
  }
  const started = sessionStartedAt(db, caller.session_id);
  const lifetime = candidates.filter(q => started !== null && q.write.at >= started && !isStateManagerName(q.write.actor_id));
  const chosen = choose(lifetime, args, `no write by this session to ${displayId(forms, target.entry_id)} changed the field a ${diagnosis} repair changes`);
  return { repair: receipt(db, forms, chosen, 'caller') };
}

// ─── Persistence ─────────────────────────────────────────────────

function writeOutcome(db: Database, row: FindingRow, notes: FindingNotes, outcome: FindingOutcome, caller: FindingCaller, at: string,
  action: 'record' | 'resolve'): FindingResult {
  const appended = appendOutcome(notes, outcome, at);
  if (appended.full) {
    db.query('UPDATE validation_findings SET notes = ? WHERE id = ?').run(JSON.stringify(appended.notes), row.id);
    audit(db, caller, 'UPDATE', row.finding_id, { capacity: true });
    return { finding_id: row.finding_id, action, status: 'unchanged', disposition: row.disposition,
      latest_outcome: recordState(notes).latest?.outcome ?? null, note: findingRefusal(FINDING_RECORD_FULL, 'nothing more until a director-commissioned pass') };
  }
  const type = findingTypeOf(outcome.diagnosis ?? recordState(notes).latest?.diagnosis, true);
  db.query(`UPDATE validation_findings SET finding_type = ?, severity = ?, disposition = ?, root_cause_code = ?,
      corrected_by_agent = ?, resolved_at = ?, notes = ? WHERE id = ?`).run(
    type, severityOf(type), dispositionOf(outcome), outcome.diagnosis ?? row.root_cause_code,
    `${caller.agent} / ${caller.session_id}`, at, JSON.stringify(appended.notes), row.id);
  audit(db, caller, 'UPDATE', row.finding_id, { outcome: outcome.outcome });
  return { finding_id: row.finding_id, action, status: 'appended', disposition: dispositionOf(outcome), latest_outcome: outcome.outcome,
    ...(outcome.repair ? { repair: outcome.repair } : {}) };
}

function unchanged(row: FindingRow, action: 'record' | 'resolve', notes: FindingNotes | null): FindingResult {
  const latest = recordState(notes).latest;
  return { finding_id: row.finding_id, action, status: 'unchanged', disposition: row.disposition, latest_outcome: latest?.outcome ?? null,
    ...(latest?.repair ? { repair: latest.repair } : {}) };
}

function audit(db: Database, caller: FindingCaller, kind: 'INSERT' | 'UPDATE', findingId: string, params: unknown): void {
  db.query(`INSERT INTO tool_write_log (tool_name, statement_kind, target_table, reason, actor_type, actor_id, session_id, params_json, rows_affected)
    VALUES ('sams_finding', ?, 'validation_findings', ?, 'agent', ?, ?, ?, 1)`).run(kind, findingId, caller.agent, caller.session_id, JSON.stringify(params));
}

/**
 * Bumped after every committed sams_finding write, so the offer builder's five-minute reuse (queue.ts) rebuilds once an
 * outcome has been recorded in this process.
 */
export let findingGeneration = 0;

function inTransaction<T>(db: Database, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    findingGeneration++;
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    throw error;
  }
}

export { FINDING_PREFIX };
