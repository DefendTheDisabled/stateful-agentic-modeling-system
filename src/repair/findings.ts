/**
 * CP-stm-104 §3.6: the repair loop's shared record — a typed subpopulation of `validation_findings` (rows whose
 * `finding_id` begins `cp104:`, notes a JSON object with `"v": 1`), written only by `sams_finding`.
 *
 * Two actions: `record` (a forwarded SAMS check line, optionally settled in the same request) and `resolve` (an outcome
 * for an offered, recorded, deferred or routed item). Repairs are bound to the change history (CP-091), never to
 * process memory. The authorized writes are found first and `correction` only selects among them: an offer repair binds
 * to a write attributed to the calling session — or, recorded with `attribution: "caller"`, to a write in this session's
 * lifetime attributed to its own director (the host's parent session); a request or pass repair to the calling
 * session's writes or, within its lifetime, the forwarding or commissioning director's; an owner completion to the
 * correcting write of any session after the routing. A stale-pointer repair must be an update whose old text carried
 * the keyed sentence and whose new text no longer does, with fewer citations of the cited entry and no added sentence
 * citing it. A write the history cannot separate from a same-second update by the same session is never bound. The
 * parent-session exception narrows who may have written; it does not identify the executor. Severity is fixed
 * (medium or low) so `trg_validation_confidence_reduce` never fires. The tool never edits entries.
 */
import type { Database } from 'bun:sqlite';
import { ownCitationPattern, ownProjectForms, type OwnProjectForms } from '../core/citations.js';
import { findReplacements } from '../core/replacement.js';
import { FindingRefusedError } from '../errors.js';
import { computeObservedRevision } from '../injection/revision.js';
import { FINDING_CALLER_ATTRIBUTION_NOTE, FINDING_RECORD_FULL, findingRefusal } from '../plugin/finding-text.js';
import {
  FINDING_PREFIX, citingSentences, digest8, entryNumber, l1Key, normalizeLine, normalizeWhitespace, parseItem, splitSentences,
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
  /** The state-manager session that recorded a reported line (CP-104 §3.6 same-request settlement). */
  recorded_by?: { session: string; agent: string };
  routed_at?: string;
  /** Audit D4: recordState's routed flag as of the latest outcome (true from a route until an owner completion). */
  routed_active?: boolean;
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
/** `director_session`: the host's parent session of the calling state-manager session, when the host knows it. */
export interface FindingCaller { session_id: string; agent: string; director_session?: string | null }
export interface FindingResult {
  finding_id: string; action: 'record' | 'resolve'; status: 'recorded' | 'appended' | 'unchanged';
  disposition: string; latest_outcome: Outcome | null; note?: string; repair?: RepairReceipt;
  /** A retry of an event already recorded: that event's outcome and receipt, apart from the record's latest state. */
  matched?: { outcome: Outcome; repair?: RepairReceipt };
}

export const NOTES_CAP_BYTES = 8192;
export const NOTES_RESERVED_BYTES = 256;
export const KEPT_TRIMMED = 5;
export const COOL_DOWN_MS = 72 * 3600 * 1000;
export const CLOSURE_LAPSE_MS = 28 * 24 * 3600 * 1000;
export const STUCK_DEFERRALS = 3;
/** UTF-8 byte limits on every string argument the record copies (§3.6). */
export const ARG_LIMITS = { line: 2048, reason: 1024, id: 200, agent: 200, forwarded_by: 400, evidence_sentence: 1024 } as const;

const OUTCOMES: readonly Outcome[] = ['repaired', 'no_change', 'routed', 'deferred', 'owner_repaired', 'owner_no_change'];
const DIAGNOSES: readonly Diagnosis[] = ['stale_pointer', 'historical', 'matching', 'content', 'structural', 'no_defect', 'insufficient_evidence'];

// ─── Small helpers ───────────────────────────────────────────────

const nowIso = (db: Database): string => db.query<{ now: string }, []>(`SELECT datetime('now') AS now`).get()!.now;
const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const str = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
const isStateManagerName = (name: string | null | undefined) => !!name && /state[-_]manager/i.test(name);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

function refuse(reason: string, allowed: string): never {
  throw new FindingRefusedError(findingRefusal(reason, allowed));
}

/** A string argument within its UTF-8 byte limit, or a refusal. */
function bounded(value: unknown, name: string, max: number): string | undefined {
  const text = str(value);
  if (text !== undefined && bytes(text) > max) refuse(`${name} is longer than ${max} bytes`, `a shorter ${name}`);
  return text;
}

/** The first `max` UTF-8 bytes of a text, cut at a character boundary. */
function clipBytes(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  let out = '';
  for (const ch of text) { if (bytes(out + ch) > max) break; out += ch; }
  return out;
}

export interface EntryRow {
  id: number; entry_id: string; type: string; title: string | null; content: string; compact_summary: string | null;
  tags: string | null; epistemic_status: string; invalid_at: string | null; version: number; estimated_tokens: number | null;
}
const ENTRY_COLUMNS = 'id, entry_id, type, title, content, compact_summary, tags, epistemic_status, invalid_at, version, estimated_tokens';

/** An own-project entry from a reference (`name:n`, `uuid:n` or `n`); 'foreign' when it names another project. */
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
  /** The write's first history row (what sams_update returns). */
  history_id: number; ids: number[]; seq_start: number; seq_end: number;
  at: string; session_id: string | null; actor_id: string | null; reason: string | null; entry_pk: number;
  /** The entry's creation row (a supersession's or merge's new entry): sequence 1 with no old value. */
  creation: boolean;
  /** Each journaled field's change and the history row that journaled it. */
  fields: Map<string, { id: number; old: string | null; new: string }>;
}

/**
 * One entry's writes since `sinceAt` (inclusive). A write is the consecutive history rows that share one timestamp,
 * session, actor and change reason (CP-091 C1: one writer journals all its rows with one timestamp and one reason); a
 * field journaled twice starts a new write, since one write journals a field once. Nothing a caller supplies splits a
 * write. Residual (CP §3.6): two same-second writes of different fields by one session with the same reason read as
 * one write. A receipt therefore names the history row of the field change that satisfied the item's predicate (audit
 * E1), never the group's first row, so a metadata stamp in the same group cannot stand as the correction; the group's
 * other fields still count toward the width, which can only read wider.
 */
export function readWrites(db: Database, entryPk: number, sinceAt: string | null): HistoryWrite[] {
  const rows = db.query<{ id: number; sequence_number: number; field_changed: string; old_value: string | null; new_value: string;
    actor_id: string | null; session_id: string | null; change_reason: string | null; created_at: string }, [number, string | null]>(
    // History times are datetime('now') text; datetime(?2) brings an ISO evidence time to the same form.
    `SELECT id, sequence_number, field_changed, old_value, new_value, actor_id, session_id, change_reason, created_at
       FROM state_history WHERE state_entry_id = ?1 AND (?2 IS NULL OR created_at >= datetime(?2)) ORDER BY sequence_number`,
  ).all(entryPk, sinceAt);
  const writes: HistoryWrite[] = [];
  let last: HistoryWrite | null = null;
  for (const row of rows) {
    const continues = last !== null && row.sequence_number === last.seq_end + 1 && row.created_at === last.at
      && row.session_id === last.session_id && row.actor_id === last.actor_id && row.change_reason === last.reason
      && !last.fields.has(row.field_changed);
    if (!continues) {
      last = { history_id: row.id, ids: [], seq_start: row.sequence_number, seq_end: row.sequence_number, at: row.created_at,
        session_id: row.session_id, actor_id: row.actor_id, reason: row.change_reason, entry_pk: entryPk,
        creation: row.sequence_number === 1 && row.old_value === null, fields: new Map() };
      writes.push(last);
    }
    last!.ids.push(row.id);
    last!.seq_end = row.sequence_number;
    last!.fields.set(row.field_changed, { id: row.id, old: row.old_value, new: row.new_value });
  }
  return writes;
}

/**
 * Journaled fields of an entry as they stood just after the write ending at `seqEnd`: today's row with every later
 * journaled change of those fields undone; an old value journaled as 'null' is NULL (CP-091's codec). The whole image
 * is null when a later row cannot be undone (a creation row) or the entry is gone.
 * Audit D3: a successor's creation row journals only its content, so its title and tags at creation come from here.
 */
export function fieldsAfter(db: Database, entryPk: number, seqEnd: number, fields: readonly string[]): Map<string, string | null> | null {
  const columns = fields.map(f => `"${f}"`).join(', ');
  const current = db.query<Record<string, string | null>, [number]>(`SELECT ${columns} FROM state_entries WHERE id = ?`).get(entryPk);
  if (!current) return null;
  const values = new Map<string, string | null>(fields.map(f => [f, current[f] ?? null]));
  // Callers pass fixed field lists (two shapes), so the statement texts stay few.
  const later = db.query<{ field_changed: string; old_value: string | null }, Array<number | string>>(
    `SELECT field_changed, old_value FROM state_history WHERE state_entry_id = ? AND sequence_number > ?
       AND field_changed IN (${fields.map(() => '?').join(', ')}) ORDER BY sequence_number DESC`).all(entryPk, seqEnd, ...fields);
  for (const row of later) {
    if (row.old_value === null) return null;
    values.set(row.field_changed, row.old_value === 'null' ? null : row.old_value);
  }
  return values;
}

/**
 * The observed revision (injection/revision.ts) of an entry as it stood just after the write ending at `seqEnd`:
 * today's row with every later journaled change of content, status or validity undone. Null when a later row cannot
 * be undone (a creation row).
 */
export function revisionAfter(db: Database, entryPk: number, seqEnd: number): string | null {
  const image = fieldsAfter(db, entryPk, seqEnd, ['content', 'epistemic_status', 'invalid_at']);
  if (!image) return null;
  const content = image.get('content'), status = image.get('epistemic_status');
  if (content === null || content === undefined || status === null || status === undefined) return null;
  return computeObservedRevision(content, status, image.get('invalid_at') ?? null);
}

const decoded = (value: string | null | undefined): string => value === null || value === undefined || value === 'null' ? '' : value;

/** Fields a content repair may change beside its own field: the summary's corresponding repoint and metadata. */
const SIDE_FIELDS = new Set(['content', 'compact_summary', 'metadata']);
const MATCHING_FIELDS = new Set(['title', 'tags', 'metadata']);

const multiset = (list: string[]) => { const m = new Map<string, number>(); for (const s of list) m.set(s, (m.get(s) ?? 0) + 1); return m; };

/** Sentences removed and added between two texts, with multiplicity. */
export function sentenceDiff(before: string, after: string): { removed: string[]; added: string[] } {
  const b = multiset(splitSentences(before)), a = multiset(splitSentences(after));
  const removed: string[] = [];
  const added: string[] = [];
  for (const [sentence, n] of b) for (let k = (a.get(sentence) ?? 0); k < n; k++) removed.push(sentence);
  for (const [sentence, n] of a) for (let k = (b.get(sentence) ?? 0); k < n; k++) added.push(sentence);
  return { removed, added };
}

/** A word's core: the token without leading or trailing punctuation (a citation keeps its inner colon). */
const core = (token: string) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/**
 * Words that may leave a sentence together with a removed citation ("see state-model:5", "per state-model:5"); none may
 * be added, and no other word may change. Audit D2: a short word is not thereby a connective ("not", "public").
 */
export const CITATION_CONNECTIVES: ReadonlySet<string> = new Set(['see', 'also', 'per', 'via', 'cf', 'and', 'or', 'in', 'under', 'by', 'at']);

/** A timestamp a source check carries after a citation: `<citation> · checked <date or date-time>`. */
const CHECKED_TIME = String.raw`\s*·?\s*checked\s+\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;

/**
 * C4/D2: whether `after` is `before` with only a citation of `cited` changed — repointed to another own entry or removed,
 * with at most three connective words (CITATION_CONNECTIVES) removed beside it and none added. A checked time right
 * after a citation may advance with it (the offer asks for that when it re-checks the source). `after` may be '' (the
 * sentence was only the citation and its connectives). Punctuation-only differences are ignored.
 */
export function citationOnlyChange(before: string, after: string, cited: string, forms: OwnProjectForms): boolean {
  // The checked time after any own citation compares equal on both sides: advancing it is part of the citation's change.
  const checked = new RegExp(ownCitationPattern(forms.name, forms.uuid).source + CHECKED_TIME, 'gi');
  const checkedTail = new RegExp(CHECKED_TIME + '$', 'i');
  const words = (s: string) => normalizeWhitespace(s.replace(checked, m => m.replace(checkedTail, ' checked'))).split(' ').map(core).filter(w => w !== '');
  const a = words(before), b = words(after);
  // Longest common subsequence of the two word lists; what is left over on each side changed.
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  // Positions in `a` the alignment removes, and the words it adds.
  const removedAt: number[] = [], added: string[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) removedAt.push(i++); else added.push(b[j++]);
  }
  while (i < a.length) removedAt.push(i++);
  added.push(...b.slice(j));
  const citation = new RegExp(`^(?:${ownCitationPattern(forms.name, forms.uuid).source})$`, 'i');
  const citesCited = (w: string) => { const m = citation.exec(w); return !!m && m[1] === cited; };
  if (!removedAt.some(k => citesCited(a[k]))) return false;
  if (added.some(citesCited)) return false;
  if (added.some(w => !citation.test(w))) return false;
  // Audits E2/G2: a connective may leave only as the lead of a dropped citation's phrase - removed positions running,
  // connectives only, straight up to a removed citation of the cited entry ("see X", "per X", "and X"). A word after the
  // citation ("(per X) under 100") or apart from it ("under 100 per X") is a claim word, so a change; and a repointed
  // citation keeps its phrase, so then no word may leave.
  const others = removedAt.filter(k => !citation.test(a[k]));
  if (others.length === 0) return true;
  if (added.length > 0 || others.length > 3) return false;
  const removedSet = new Set(removedAt);
  const leadsDroppedCitation = (k: number): boolean => {
    for (let e = k; removedSet.has(e); e++) {
      if (citesCited(a[e])) return true;
      if (!CITATION_CONNECTIVES.has(a[e].toLowerCase())) return false;
    }
    return false;
  };
  return others.every(leadsDroppedCitation);
}

/**
 * Pair each added sentence with a removed one it changes by citation only; unpaired removed sentences must be only a
 * citation and connectives. True when every sentence that changed is accounted for that way.
 */
function citationOnlyPairs(removed: string[], added: string[], cited: string, forms: OwnProjectForms): boolean {
  const open = [...removed];
  for (const sentence of added) {
    const k = open.findIndex(r => citationOnlyChange(r, sentence, cited, forms));
    if (k < 0) return false;
    open.splice(k, 1);
  }
  return open.every(r => citationOnlyChange(r, '', cited, forms));
}

/** Own-project citations of entry `cited` in a text. */
function citationCount(text: string, cited: string, forms: OwnProjectForms): number {
  let n = 0;
  for (const match of text.matchAll(ownCitationPattern(forms.name, forms.uuid))) if (match[1] === cited) n++;
  return n;
}

const carriesKey = (text: string, item: ParsedItem, forms: OwnProjectForms) =>
  citingSentences(text, item.cited!, forms.name, forms.uuid).some(sentence => digest8(sentence) === item.digest);

/**
 * §3.6 stale-pointer repair test for one write: in `content` or `compact_summary`, the old text (or, for a successor's
 * creation, its predecessor's text) carried the keyed sentence, the new text does not, and it cites the cited entry
 * fewer times — a repoint or removal, not a rewording. The width is `span` (content) or `field` (summary) when the only
 * sentences removed are the keyed one and no more were added than removed, a summary change beside a content repair
 * only repoints the same citation, and no other journaled field changed; otherwise `wider`.
 */
export function stalePointerChange(write: HistoryWrite, item: ParsedItem, forms: OwnProjectForms,
  predecessor?: { content: string; compact_summary: string | null }): { field: 'content' | 'compact_summary'; width: WriteWidth; before: string } | null {
  for (const field of ['content', 'compact_summary'] as const) {
    const change = write.fields.get(field);
    if (!change) continue;
    const before = change.old === null ? (predecessor ? decoded(predecessor[field]) : null) : decoded(change.old);
    if (before === null) continue;
    const after = decoded(change.new);
    if (!carriesKey(before, item, forms) || carriesKey(after, item, forms)) continue;
    if (citationCount(after, item.cited!, forms) >= citationCount(before, item.cited!, forms)) continue;
    // C3: a sentence the write added must not cite the entry again (a rewording that keeps the pointer is no repair).
    if (sentenceDiff(before, after).added.some(sentence => citationCount(sentence, item.cited!, forms) > 0)) continue;
    return { field, width: staleWidth(write, field, item, forms, before, after), before };
  }
  return null;
}

function staleWidth(write: HistoryWrite, field: 'content' | 'compact_summary', item: ParsedItem, forms: OwnProjectForms,
  before: string, after: string): WriteWidth {
  for (const name of write.fields.keys()) if (!SIDE_FIELDS.has(name)) return 'wider';
  const own = sentenceDiff(before, after);
  if (own.removed.length === 0 || own.removed.some(sentence => digest8(sentence) !== item.digest)) return 'wider';
  if (!citationOnlyPairs(own.removed, own.added, item.cited!, forms)) return 'wider';
  if (field === 'compact_summary') return write.fields.has('content') ? 'wider' : 'field';
  const summary = write.fields.get('compact_summary');
  if (summary) {
    // The summary beside a content repair may only repoint or drop the same citation, sentence for sentence.
    const side = sentenceDiff(decoded(summary.old), decoded(summary.new));
    if (side.removed.length === 0 || !side.removed.every(sentence => citationCount(sentence, item.cited!, forms) > 0)
      || !citationOnlyPairs(side.removed, side.added, item.cited!, forms)) return 'wider';
  }
  return 'span';
}

/** A reported item's content or citation change: `span` for at most one sentence out and one in, else `wider`. */
function narrowOrWider(write: HistoryWrite): WriteWidth {
  for (const name of write.fields.keys()) if (!SIDE_FIELDS.has(name)) return 'wider';
  const change = write.fields.get('content');
  if (!change) return 'wider';
  const diff = sentenceDiff(decoded(change.old), decoded(change.new));
  return diff.removed.length <= 1 && diff.added.length <= 1 ? 'span' : 'wider';
}

// ─── Reading this CP's rows ──────────────────────────────────────

interface FindingRow {
  id: number; finding_id: string; state_entry_id: number | null; session_id: string | null; finding_type: string;
  severity: string; disposition: string; root_cause_code: string | null; detected_by_agent: string | null;
  corrected_by_agent: string | null; detected_at: string; resolved_at: string | null; notes: string | null;
}

const isOutcome = (o: unknown): o is FindingOutcome => {
  const v = o as FindingOutcome;
  return !!v && typeof v === 'object' && OUTCOMES.includes(v.outcome) && typeof v.at === 'string' && typeof v.session === 'string'
    && (v.diagnosis === undefined || DIAGNOSES.includes(v.diagnosis))
    && (v.repair === undefined || (!!v.repair && typeof v.repair === 'object' && typeof v.repair.history_id === 'number' && typeof v.repair.entry_id === 'string'));
};

/** The notes, structurally checked; null when they are not this CP's v1 form (counted unreadable by readers). */
export function parseNotes(raw: string | null): FindingNotes | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as FindingNotes;
    const ok = !!value && value.v === 1 && (value.class === 'reported' || value.class === 'stale-pointer')
      && !!value.evidence && typeof value.evidence === 'object' && Array.isArray(value.outcomes) && value.outcomes.every(isOutcome)
      && Number.isSafeInteger(value.deferrals_total) && Number.isSafeInteger(value.closures_total);
    return ok ? value : null;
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

const notesBytes = (notes: FindingNotes) => bytes(JSON.stringify(notes));
const NOTES_ROOM = NOTES_CAP_BYTES - NOTES_RESERVED_BYTES;

/**
 * The notes after appending, or — when even the trimmed record would exceed the room — the unchanged notes with a
 * capacity marker, which fits in the reserved bytes because the notes before it were within the room.
 */
function appendOutcome(notes: FindingNotes, outcome: FindingOutcome, at: string): { notes: FindingNotes; full: boolean } {
  const next: FindingNotes = {
    ...notes, outcomes: [...notes.outcomes, outcome],
    deferrals_total: notes.deferrals_total + (outcome.outcome === 'deferred' ? 1 : 0),
    closures_total: notes.closures_total + (outcome.outcome === 'no_change' ? 1 : 0),
    ...(outcome.outcome === 'routed' ? { routed_at: at } : {}),
  };
  // Audit D4: whether routing is still active, stored as recordState computes it, so the builder's bounded SQL read
  // tests the active route rather than whether one ever happened. routed_at keeps the history.
  next.routed_active = recordState(next).routed;
  const fitted = trimmed(next);
  if (notesBytes(fitted) <= NOTES_ROOM) return { notes: fitted, full: false };
  return { notes: { ...notes, capacity: { refused_at: at, needed_bytes: notesBytes(fitted) } }, full: true };
}

/** A first record's notes must fit the room before anything is inserted. */
function assertFirstNotesFit(notes: FindingNotes): void {
  if (notesBytes(notes) > NOTES_ROOM) refuse(`${FINDING_RECORD_FULL}: the record would exceed ${NOTES_ROOM} bytes`, 'shorter arguments');
}

// ─── Qualifying writes and their authority ───────────────────────

interface Qualifier {
  write: HistoryWrite; entry: EntryRow; width: WriteWidth; field?: 'content' | 'compact_summary'; before?: string;
  /** Audit E1: the history row of the change that satisfied the predicate; the receipt names it. */
  anchor: number;
}

interface QualifyOptions {
  item: ParsedItem | null;
  /** A repair of the unit itself: creation rows (a successor's) never qualify. */
  inPlace: boolean;
  /** For a successor's creation row, the routed unit the creation replaced. */
  predecessor?: EntryRow;
}

/** Writes to `entry` after `sinceAt` that change what the diagnosis names (§3.6). */
function qualifyingWrites(db: Database, forms: OwnProjectForms, entry: EntryRow, sinceAt: string | null, diagnosis: Diagnosis,
  options: QualifyOptions): Qualifier[] {
  const out: Qualifier[] = [];
  for (const write of readWrites(db, entry.id, sinceAt)) {
    if (write.creation && options.inPlace) continue;
    if (diagnosis === 'matching') {
      if (write.creation) {
        // C8: an owner's supersession of a working model — the successor's title or tags differ from the predecessor's.
        const pred = options.predecessor;
        if (!pred) continue;
        // Audit D3: the creation row journals only content; the successor's title and tags at creation are its
        // current ones with every later journaled change undone.
        const atCreation = fieldsAfter(db, entry.id, write.seq_end, ['title', 'tags']);
        if (!atCreation) continue;
        if (decoded(atCreation.get('title')) === decoded(pred.title) && decoded(atCreation.get('tags')) === decoded(pred.tags)) continue;
        out.push({ write, entry, width: 'wider', anchor: write.history_id });
        continue;
      }
      const matched = write.fields.get('title') ?? write.fields.get('tags');
      if (!matched) continue;
      const beyond = [...write.fields.keys()].some(name => !MATCHING_FIELDS.has(name));
      out.push({ write, entry, width: beyond ? 'wider' : 'field', anchor: matched.id });
      continue;
    }
    if (diagnosis === 'stale_pointer' && options.item?.kind === 'stale') {
      const change = stalePointerChange(write, options.item, forms, write.creation ? options.predecessor : undefined);
      if (change) out.push({ write, entry, width: change.width, field: change.field, before: change.before,
        anchor: write.creation ? write.history_id : write.fields.get(change.field)!.id });
      continue;
    }
    // A reported item's content or citation correction: a content change in place, or a successor's creation.
    const content = write.fields.get('content');
    if (!content) continue;
    out.push({ write, entry, width: write.creation ? 'wider' : narrowOrWider(write), anchor: write.creation ? write.history_id : content.id });
  }
  return out;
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

/**
 * Who may have made a qualifying write: the calling session itself (always), and the named other sessions (its
 * director, a forwarding director, a director reporting its own line) only for writes inside the calling session's
 * lifetime. Unknown lifetime admits only the calling session's own writes.
 */
interface Authority { own: string; others: Map<string, Attribution>; lifetimeFrom: string | null }

function authorize(candidates: Qualifier[], auth: Authority): Array<Qualifier & { attribution: Attribution }> {
  const out: Array<Qualifier & { attribution: Attribution }> = [];
  for (const q of candidates) {
    const session = q.write.session_id;
    if (session === auth.own) { out.push({ ...q, attribution: 'own' }); continue; }
    const as = session ? auth.others.get(session) : undefined;
    if (as && auth.lifetimeFrom !== null && q.write.at >= auth.lifetimeFrom && !isStateManagerName(q.write.actor_id)) out.push({ ...q, attribution: as });
  }
  return out;
}

/**
 * Pick the write among the authorized ones. `correction` selects within them, never beyond: a number is a history row
 * of the write (the history_id an update returned); an entry ID selects the write to that entry and must be unique.
 */
function choose<T extends Qualifier>(forms: OwnProjectForms, db: Database, candidates: T[], args: FindingArgs, none: string): T {
  const correction = str(args.correction);
  if (correction) {
    let matches: T[];
    if (/^[1-9][0-9]*$/.test(correction)) matches = candidates.filter(q => q.write.ids.includes(Number(correction)));
    else {
      const named = ownEntryByRef(db, forms, correction);
      matches = named && named !== 'foreign' ? candidates.filter(q => q.entry.entry_id === named.entry_id) : [];
    }
    if (matches.length === 0) refuse(`no write this item accepts matches correction ${correction}`, 'a correction naming a qualifying write by this session or its director');
    if (matches.length > 1) refuse(`${matches.length} qualifying writes to ${correction}; name the history_id the write returned`, 'correction: the history_id of one write');
    return matches[0];
  }
  if (candidates.length === 0) refuse(none, 'a repair bound to a write that changed what the diagnosis names');
  if (candidates.length > 1) refuse(`${candidates.length} writes qualify; name one with correction`, 'correction: the history_id an update returned, or the new entry\'s ID');
  return candidates[0];
}

/**
 * Audit G1: the history rows of the write a receipt was bound to, kept beside the receipt (never stored), so a retry
 * matches a recorded event by its write even when the anchor the predicate picks has moved within that write.
 */
const receiptGroups = new WeakMap<RepairReceipt, readonly number[]>();

/** The recorded outcome carrying a repair of the same write as `repair`, if any. */
function sameEvent(notes: FindingNotes, repair: RepairReceipt): FindingOutcome | undefined {
  const ids = receiptGroups.get(repair) ?? [repair.history_id];
  return notes.outcomes.find(o => o.repair !== undefined && ids.includes(o.repair.history_id));
}

function receipt(forms: OwnProjectForms, db: Database, q: Qualifier, attribution: Attribution): RepairReceipt {
  const revision = revisionAfter(db, q.entry.id, q.write.seq_end);
  if (revision === null) refuse('the history cannot reconstruct the entry as this write left it', 'a repair whose write the history can reconstruct');
  const r: RepairReceipt = {
    entry_id: displayId(forms, q.entry.entry_id), write: q.width, history_id: q.anchor,
    observed_revision: revision, attributed_session: q.write.session_id, attribution,
  };
  receiptGroups.set(r, q.write.ids);
  return r;
}

// ─── Allowed pairs ───────────────────────────────────────────────

type Pairs = ReadonlyArray<readonly [Outcome, readonly Diagnosis[]]>;
const PAIRS: { record: Pairs; offered: Pairs; reportedRequest: Pairs } = {
  record: [['repaired', ['content', 'stale_pointer', 'matching']], ['no_change', ['no_defect', 'insufficient_evidence']]],
  offered: [['repaired', ['stale_pointer', 'matching']], ['no_change', ['historical', 'no_defect', 'insufficient_evidence']],
    ['routed', ['stale_pointer', 'content', 'structural', 'matching']], ['deferred', []]],
  // A reported line resolved under a request's mandate: its settlements, and the offered routes.
  reportedRequest: [['repaired', ['content', 'stale_pointer', 'matching']], ['no_change', ['no_defect', 'insufficient_evidence']],
    ['routed', ['stale_pointer', 'content', 'structural', 'matching']], ['deferred', []]],
};
const pairsText = (pairs: Pairs) => pairs.map(([o, d]) => d.length ? `${o} (${d.join(', ')})` : o).join('; ');
const allows = (pairs: Pairs, s: Settlement) => {
  const allowed = pairs.find(([o]) => o === s.outcome);
  return !!allowed && (s.outcome === 'deferred' || (!!s.diagnosis && allowed[1].includes(s.diagnosis)));
};

// ─── record ──────────────────────────────────────────────────────

export function executeFinding(db: Database, args: FindingArgs, caller: FindingCaller): FindingResult {
  for (const [name, max] of [['item', ARG_LIMITS.id], ['entry_id', ARG_LIMITS.id], ['repaired_entry', ARG_LIMITS.id], ['correction', ARG_LIMITS.id],
    ['reported_by_agent', ARG_LIMITS.agent], ['reported_by_session', ARG_LIMITS.id], ['forwarded_by', ARG_LIMITS.forwarded_by],
    ['line', ARG_LIMITS.line], ['reason', ARG_LIMITS.reason]] as const) bounded(args[name], name, max);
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
  const reporterAgent = str(args.reported_by_agent), reporterSession = str(args.reported_by_session);
  if (!reporterAgent || !reporterSession) refuse('reported_by_agent and reported_by_session are required', 'record with who wrote the line');
  const ref = str(args.entry_id);
  if (!ref) refuse('entry_id is required', 'record with this project\'s entry');
  const target = ownEntryByRef(db, forms, ref);
  if (target === 'foreign') refuse('the entry is another project\'s; record nothing, and correct it with target_project or report it to your director', 'this project\'s entries only');
  if (!target) refuse(`entry ${ref} was not found in this project`, 'record with this project\'s entry');
  const normalized = normalizeLine(line);
  const key = l1Key(kind, entryNumber(target.entry_id), normalized);
  const forwarder = parseForwarder(args.forwarded_by);
  const settlement = settlementFrom(args, PAIRS.record);

  return inTransaction(db, () => {
    const at = nowIso(db);
    const existing = readFinding(db, key);
    if (existing) {
      const notes = parseNotes(existing.notes);
      const state = recordState(notes);
      // A forwarded retry deduplicates; an unsettled record completed by this request appends its settlement.
      if (!settlement || state.latest || !notes) return unchanged(existing, 'record', notes);
      const outcome = settleRecord(db, forms, target, settlement, caller, forwarder ?? notes.forwarded_by, reporterSession,
        recordedSince(existing.detected_at), at, args);
      return writeOutcome(db, existing, notes, outcome, caller, at, 'record');
    }
    // A report must still name a current entry, unless this request already superseded it and names the successor.
    if (target.invalid_at !== null) {
      const repaired = str(args.repaired_entry) ? ownEntryByRef(db, forms, str(args.repaired_entry)!) : null;
      if (!repaired || repaired === 'foreign' || currentOf(db, target) !== repaired.entry_id || settlement?.outcome !== 'repaired') {
        refuse(`entry ${ref} is no longer current`, 'record against the current entry, or give repaired_entry as its current successor with a repaired outcome');
      }
    }
    const notes: FindingNotes = {
      v: 1, class: 'reported', evidence: { kind, line: normalized, entry: target.entry_id },
      ...(forwarder ? { forwarded_by: forwarder } : {}), recorded_by: { session: caller.session_id, agent: caller.agent },
      outcomes: [], deferrals_total: 0, closures_total: 0,
    };
    assertFirstNotesFit(notes);
    let outcome: FindingOutcome | null = null;
    // A new record settled in the request that recorded it: the correction may precede the record within this session.
    if (settlement) outcome = settleRecord(db, forms, target, settlement, caller, forwarder, reporterSession, null, at, args);
    let finalNotes = notes;
    if (outcome) {
      const appended = appendOutcome(notes, outcome, at);
      if (appended.full) refuse(`${FINDING_RECORD_FULL}: the record with its outcome would exceed ${NOTES_ROOM} bytes`, 'a shorter reason');
      finalNotes = appended.notes;
    }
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

/**
 * The earliest time a correction of an already-recorded line may have: the record's detection time, for every session.
 * A session id is not a request (a session is resumed for later requests), so the recording session gets no wider
 * window; a correction made before the line was recorded is recorded with `record` and its settlement instead.
 */
function recordedSince(detectedAt: string): string {
  return detectedAt;
}

interface Settlement { outcome: Outcome; diagnosis?: Diagnosis; reason: string }
function settlementFrom(args: FindingArgs, pairs: Pairs): Settlement | null {
  const outcome = str(args.outcome) as Outcome | undefined;
  if (!outcome) return null;
  if (!OUTCOMES.includes(outcome)) refuse(`outcome ${outcome} is not one of ${OUTCOMES.join(', ')}`, pairsText(pairs));
  const diagnosis = str(args.diagnosis) as Diagnosis | undefined;
  if (diagnosis && !DIAGNOSES.includes(diagnosis)) refuse(`diagnosis ${diagnosis} is not one of ${DIAGNOSES.join(', ')}`, pairsText(pairs));
  const reason = str(args.reason);
  if (!reason) refuse('a reason is required', pairsText(pairs));
  return { outcome, diagnosis, reason };
}

/** The other sessions whose writes a request repair accepts: the forwarder (or the reporting director) and the host's director. */
function requestOthers(caller: FindingCaller, forwarder: FindingNotes['forwarded_by'] | undefined, reporterSession: string | undefined): Map<string, Attribution> {
  const others = new Map<string, Attribution>();
  const forwarding = forwarder?.session ?? reporterSession;
  if (forwarding && forwarding !== caller.session_id) others.set(forwarding, 'director');
  if (caller.director_session && caller.director_session !== caller.session_id) others.set(caller.director_session, 'director');
  return others;
}

function settleRecord(db: Database, forms: OwnProjectForms, target: EntryRow, s: Settlement, caller: FindingCaller,
  forwarder: FindingNotes['forwarded_by'] | undefined, reporterSession: string, sinceAt: string | null, at: string, args: FindingArgs): FindingOutcome {
  if (!allows(PAIRS.record, s)) {
    refuse(`${s.outcome}${s.diagnosis ? ` with ${s.diagnosis}` : ''} is not a settlement of a recorded line`, pairsText(PAIRS.record));
  }
  const base: FindingOutcome = { outcome: s.outcome, diagnosis: s.diagnosis, reason: s.reason, at, session: caller.session_id, agent: caller.agent, origin: 'request', ...extras(args) };
  if (s.outcome !== 'repaired') return base;
  const auth: Authority = { own: caller.session_id, others: requestOthers(caller, forwarder, reporterSession), lifetimeFrom: sessionStartedAt(db, caller.session_id) };
  const repair = bindReportedRepair(db, forms, target, s.diagnosis!, sinceAt, auth, args);
  return { ...base, repair };
}

/** A reported line's repair: a write to the entry, or to its current successor named by repaired_entry. */
function bindReportedRepair(db: Database, forms: OwnProjectForms, target: EntryRow, diagnosis: Diagnosis, sinceAt: string | null,
  auth: Authority, args: FindingArgs): RepairReceipt {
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
  const candidates = entries.flatMap(entry => qualifyingWrites(db, forms, entry, sinceAt, diagnosis,
    { item: null, inPlace: entry.entry_id === target.entry_id, predecessor: entry.entry_id === target.entry_id ? undefined : target }));
  const authorized = authorize(candidates, auth);
  const chosen = choose(forms, db, authorized, args, `no write by this session or its director to ${displayId(forms, target.entry_id)} changed what a ${diagnosis} repair changes`);
  return receipt(forms, db, chosen, chosen.attribution);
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
  const s = settlementFrom(args, PAIRS.offered);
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
    if (existing && existing.notes && !parseNotes(existing.notes)) refuse('the record\'s notes are unreadable', 'a director-commissioned pass');
    const notes: FindingNotes = parseNotes(existing?.notes ?? null) ?? {
      v: 1, class: 'stale-pointer', evidence: staleEvidence(forms, item, target), outcomes: [], deferrals_total: 0, closures_total: 0,
    };
    const state = recordState(notes);
    if (state.full) refuse(FINDING_RECORD_FULL, 'nothing more until a director-commissioned pass');
    if (state.latest?.outcome === 'owner_no_change') return unchanged(existing!, 'resolve', notes);

    // Owner completions: of a routed item; a retry of a completion already recorded returns it (event idempotence).
    const routedIndex = notes.outcomes.findLastIndex(o => o.outcome === 'routed');
    const routedDiagnosis = routedIndex >= 0 ? notes.outcomes[routedIndex].diagnosis : undefined;
    if (isOwner) {
      if (routedIndex < 0) refuse('the item is not routed', pairsText(PAIRS.offered));
      if (s.diagnosis && routedDiagnosis && s.diagnosis !== routedDiagnosis) refuse(`an owner completion keeps the routed diagnosis ${routedDiagnosis}`, `${s.outcome} (${routedDiagnosis})`);
      if (!state.routed) {
        if (s.outcome === 'owner_repaired') {
          const bound = bindOwnerRepair(db, forms, item, target, notes, routedDiagnosis ?? 'content', args);
          const matched = sameEvent(notes, bound);
          if (matched) return unchanged(existing!, 'resolve', notes, matched);
        }
        refuse('the routed item already has its owner completion', 'nothing: the owner completion is recorded');
      }
    } else if (state.routed) return unchanged(existing!, 'resolve', notes);

    const sameRequest = item.kind === 'l1' && trigger === 'request' && notes.recorded_by?.session === caller.session_id;
    const pairs = isOwner ? PAIRS.offered : item.kind === 'l1' && trigger === 'request' ? PAIRS.reportedRequest : PAIRS.offered;
    if (!isOwner && !allows(pairs, s)) refuse(`${s.outcome}${s.diagnosis ? ` with ${s.diagnosis}` : ''} is not allowed for this item`, pairsText(pairs));

    const origin: Origin = isOwner ? 'owner' : trigger === 'notice' ? 'offer' : sameRequest ? 'request' : 'pass';
    // C6: an owner completion carries the routed diagnosis when it names none, so later readers apply the right rule.
    const diagnosis = s.diagnosis ?? (isOwner ? routedDiagnosis : undefined);
    const outcome: FindingOutcome = { outcome: s.outcome, ...(diagnosis ? { diagnosis } : {}), reason: s.reason,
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
      if (!carriesKey(target.content, item, forms) && !carriesKey(decoded(target.compact_summary), item, forms)) {
        refuse('the unit no longer carries this sentence; nothing to record', 'nothing: the item no longer applies');
      }
    }
    if (s.outcome === 'repaired' || s.outcome === 'owner_repaired') {
      let repair: RepairReceipt;
      if (isOwner) repair = bindOwnerRepair(db, forms, item, target, notes, notes.outcomes[routedIndex].diagnosis ?? 'content', args);
      else {
        const bound = bindItemRepair(db, forms, item, target, notes, existing, s.diagnosis!, origin, caller, args);
        repair = bound.repair;
        // A first repair of a stale pointer records where its evidence was: the write's old text.
        if (!existing && bound.field) notes.evidence = { ...notes.evidence, field: bound.field === 'compact_summary' ? 'summary' : 'content',
          sentence: bound.sentence ?? notes.evidence.sentence ?? null };
      }
      // Event idempotence: a receipt already on the record returns its outcome, from any session.
      const matched = sameEvent(notes, repair);
      if (matched) return unchanged(existing!, 'resolve', notes, matched);
      outcome.repair = repair;
      if (repair.attribution === 'caller') note = FINDING_CALLER_ATTRIBUTION_NOTE;
    }
    if (!existing) {
      assertFirstNotesFit(notes);
      const appended = appendOutcome(notes, outcome, at);
      if (appended.full) refuse(`${FINDING_RECORD_FULL}: the record with its outcome would exceed ${NOTES_ROOM} bytes`, 'a shorter reason');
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

/** A new stale-pointer record's evidence from the unit as it stands (the field is fixed by a repair's write, if any). */
function staleEvidence(forms: OwnProjectForms, item: ParsedItem, unit: EntryRow): Record<string, unknown> {
  const find = (text: string) => citingSentences(text, item.cited!, forms.name, forms.uuid).find(s => digest8(s) === item.digest);
  const inContent = find(unit.content);
  const inSummary = inContent ? undefined : find(decoded(unit.compact_summary));
  const sentence = inContent ?? inSummary;
  return { unit: unit.entry_id, field: inSummary ? 'summary' : inContent ? 'content' : null,
    sentence: sentence ? clipBytes(sentence, ARG_LIMITS.evidence_sentence) : null,
    cited: `${forms.canonical}:${item.cited}`, state: item.stateClass };
}

function citedHead(db: Database, forms: OwnProjectForms, cited: string): string | null {
  const row = entryByNumber(db, forms, cited);
  return row ? currentOf(db, row) : null;
}

/**
 * An offer's or pass's repair of the item (§3.6): an in-place update of the unit after the evidence time. Offer: the
 * calling session's own write, or — recorded with attribution "caller" — a write in its lifetime attributed to its
 * director. Pass and request: the calling session's writes, or in its lifetime the director's or the forwarder's.
 */
function bindItemRepair(db: Database, forms: OwnProjectForms, item: ParsedItem, target: EntryRow, notes: FindingNotes, existing: FindingRow | null,
  diagnosis: Diagnosis, origin: Origin, caller: FindingCaller, args: FindingArgs): { repair: RepairReceipt; field?: 'content' | 'compact_summary'; sentence?: string } {
  if (item.kind === 'stale' && target.invalid_at !== null) refuse('the unit was superseded or retired; an offered repair is an in-place update of the unit', 'no_change, routed or deferred; a successor\'s correction is an owner completion');
  const lastRepairAt = [...notes.outcomes].reverse().find(o => o.repair)?.at ?? null;
  let sinceAt: string | null;
  if (item.kind === 'stale') {
    const cited = entryByNumber(db, forms, item.cited!);
    const times = [lastRepairAt, cited?.invalid_at ?? null].filter((t): t is string => !!t).sort((a, b) => sqliteMs(a) - sqliteMs(b));
    sinceAt = times.at(-1) ?? null;
  } else {
    sinceAt = recordedSince(existing!.detected_at);
    if (lastRepairAt && (sinceAt === null || sqliteMs(lastRepairAt) > sqliteMs(sinceAt))) sinceAt = lastRepairAt;
  }
  const candidates = qualifyingWrites(db, forms, target, sinceAt, diagnosis, { item: item.kind === 'stale' ? item : null, inPlace: true });
  const lifetimeFrom = sessionStartedAt(db, caller.session_id);
  const others = origin === 'offer'
    ? new Map<string, Attribution>(caller.director_session && caller.director_session !== caller.session_id ? [[caller.director_session, 'caller']] : [])
    : requestOthers(caller, notes.forwarded_by, item.kind === 'l1' && !notes.forwarded_by ? existing?.session_id ?? undefined : undefined);
  const authorized = authorize(candidates, { own: caller.session_id, others, lifetimeFrom });
  const chosen = choose(forms, db, authorized, args,
    `no write by this session${origin === 'offer' ? '' : ' or its director'} to ${displayId(forms, target.entry_id)} changed what a ${diagnosis} repair changes`);
  const sentence = chosen.before && item.kind === 'stale'
    ? citingSentences(chosen.before, item.cited!, forms.name, forms.uuid).find(s => digest8(s) === item.digest) : undefined;
  return { repair: receipt(forms, db, chosen, chosen.attribution), field: chosen.field,
    sentence: sentence ? clipBytes(sentence, ARG_LIMITS.evidence_sentence) : undefined };
}

/**
 * An owner completion: the correcting write of any session after the routing, to the routed entry or to its current
 * successor (`repaired_entry`), where a stale pointer's sentence must have gone from the text that carried it.
 */
function bindOwnerRepair(db: Database, forms: OwnProjectForms, item: ParsedItem, target: EntryRow, notes: FindingNotes,
  routedDiagnosis: Diagnosis, args: FindingArgs): RepairReceipt {
  const routedAt = notes.routed_at ?? null;
  const repairedRef = str(args.repaired_entry);
  let entry = target;
  if (repairedRef) {
    const repaired = ownEntryByRef(db, forms, repairedRef);
    if (!repaired || repaired === 'foreign') refuse(`repaired_entry ${repairedRef} was not found in this project`, 'repaired_entry as the target or its current successor');
    if (repaired.entry_id !== target.entry_id && currentOf(db, target) !== repaired.entry_id) refuse(`${repairedRef} is not the current successor of the routed entry`, 'repaired_entry as the target or its current successor');
    entry = repaired;
  }
  const stale = item.kind === 'stale' && (routedDiagnosis === 'stale_pointer' || routedDiagnosis === 'content');
  if (stale && (carriesKey(entry.content, item, forms) || carriesKey(decoded(entry.compact_summary), item, forms))) {
    refuse('the routed sentence still carries the citation', 'owner_repaired once the citation is gone; or owner_no_change');
  }
  let candidates: Qualifier[];
  if (stale) {
    candidates = qualifyingWrites(db, forms, entry, routedAt, 'stale_pointer',
      { item, inPlace: entry.entry_id === target.entry_id, predecessor: entry.entry_id !== target.entry_id ? target : undefined });
  } else {
    candidates = qualifyingWrites(db, forms, entry, routedAt, routedDiagnosis === 'matching' ? 'matching' : 'content',
      { item: null, inPlace: entry.entry_id === target.entry_id, predecessor: entry.entry_id !== target.entry_id ? target : undefined });
  }
  const chosen = choose(forms, db, candidates, args, 'no governed write to that entry after the routing changed it');
  return receipt(forms, db, chosen, 'director');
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

function unchanged(row: FindingRow, action: 'record' | 'resolve', notes: FindingNotes | null, matched?: FindingOutcome): FindingResult {
  const latest = recordState(notes).latest;
  // A matched retry names its own event; `repair` stays the latest outcome's receipt, never the matched one's in disguise.
  return { finding_id: row.finding_id, action, status: 'unchanged', disposition: row.disposition, latest_outcome: latest?.outcome ?? null,
    ...(latest?.repair ? { repair: latest.repair } : {}),
    ...(matched ? { matched: { outcome: matched.outcome, ...(matched.repair ? { repair: matched.repair } : {}) } } : {}) };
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
