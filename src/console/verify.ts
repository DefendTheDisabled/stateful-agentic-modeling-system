/**
 * CP-stm-104 §3.7: verification of each repair outcome — valid (the tool accepted it), delivered (a later selection
 * shows the corrected form), pending, or unverified (pending after 14 days). Delivery is computed from records SAMS
 * keeps: confirmed session-start rows (`injection_log` initial rows with `carrier_saved = 1` and an exact
 * `observed_revision`), search observations (A2 v2) and the change history (CP-091). One delivery per repair
 * occurrence: a witness counts only inside its repair's interval, which ends at the first later write where the
 * repaired predicate fails again.
 */
import type { Database } from 'bun:sqlite';
import { computeObservedRevision } from '../injection/revision.js';
import { fieldsAfter, readWrites, type FindingNotes, type FindingOutcome, type HistoryWrite } from '../repair/findings.js';
import { citingSentences, digest8, entryNumber, parseItem } from '../repair/keys.js';
import type { OwnProjectForms } from '../core/citations.js';
import { once } from './sql.js';

export type Verification = 'valid' | 'delivered' | 'pending' | 'unverified' | 'not_computed';
export const UNVERIFIED_AFTER_MS = 14 * 24 * 3600 * 1000;

/**
 * CP-stm-114 (A2 payload v3): the holder-lane rows one search record carries, each with the `delivered` flag read from
 * the rendered output when the record was written. `owl` is false for a record with no OWL facts (every version-1 and
 * -2 record, the legacy regimes, an error response). A lane row is not a ranked row: nothing here reads `page`, and no
 * rank is assigned or inferred. A row the ranker selected and the output omitted is `delivered: false`.
 */
export function laneRowsOf(payload: unknown): { owl: boolean; rows: Array<{ canonical_id: string | null; delivered: boolean }> } {
  const owl = (payload as { owl?: unknown } | null | undefined)?.owl;
  if (!owl || typeof owl !== 'object') return { owl: false, rows: [] };
  const rows = (owl as { lane?: { rows?: unknown } }).lane?.rows;
  return { owl: true, rows: Array.isArray(rows)
    ? rows.map((row: any) => ({ canonical_id: typeof row?.canonical_id === 'string' ? row.canonical_id : null, delivered: row?.delivered === true })) : [] };
}

const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const decoded = (value: string | null | undefined): string | null => value === undefined ? null : value === 'null' ? null : value;

interface Version { at: string; seq: number; content: string; status: string; invalid: string | null; title: string | null; tags: string | null }

/**
 * The entry's versions from the write containing history row `historyId` on, in sequence order, reconstructed from its
 * history (each write boundary's new values over the image before it). Returns null when that write is not found or the
 * history cannot establish the image (a field journaled as the ambiguous text 'null').
 */
function versionsFrom(db: Database, entryPk: number, historyId: number): Version[] | null {
  const all = readWrites(db, entryPk, null);
  const image: Partial<Version> = {};
  const apply = (write: HistoryWrite) => {
    for (const [field, change] of write.fields) {
      if (field === 'content') image.content = change.new;
      else if (field === 'epistemic_status') image.status = change.new;
      else if (field === 'invalid_at') image.invalid = decoded(change.new);
      else if (field === 'title') image.title = decoded(change.new);
      else if (field === 'tags') image.tags = decoded(change.new);
    }
  };
  const current = once(db).query<{ content: string; epistemic_status: string; invalid_at: string | null; title: string | null; tags: string | null }, [number]>(
    'SELECT content, epistemic_status, invalid_at, title, tags FROM state_entries WHERE id = ?').get(entryPk);
  if (!current) return null;
  // Each field starts at the old value of its first journaled change, or, never journaled, at its current value
  // (unchanged since the entry was created). A creation row's old value is NULL, which the walk then overwrites.
  const first = (field: string): { old: string | null } | undefined => {
    for (const write of all) { const change = write.fields.get(field); if (change) return change; }
    return undefined;
  };
  const start = (field: string, now: string | null): string | null => { const change = first(field); return change ? decoded(change.old) : now; };
  image.status = start('epistemic_status', current.epistemic_status) ?? undefined;
  image.invalid = start('invalid_at', current.invalid_at);
  image.title = start('title', current.title);
  image.tags = start('tags', current.tags);
  image.content = start('content', current.content) ?? undefined;
  const out: Version[] = [];
  let started = false;
  for (const write of all) {
    apply(write);
    // Audit C6: the interval starts at the correcting write itself, found by its history row, not by its second.
    if (!started && !write.ids.includes(historyId)) continue;
    started = true;
    if (image.content === undefined || image.status === undefined) return null;
    out.push({ at: write.at, seq: write.seq_start, content: image.content, status: image.status, invalid: image.invalid ?? null, title: image.title ?? null, tags: image.tags ?? null });
  }
  return started ? out : null;
}

export interface VerifyContext { db: Database; forms: OwnProjectForms; nowMs: number }

/** This project's stored and display forms of one entry number (audit F10: identity is project-qualified). */
function ownIds(forms: OwnProjectForms, number: string): Set<string> {
  return new Set([forms.canonical, forms.name, ...forms.prefixes].filter(Boolean).map(prefix => `${prefix}:${number}`));
}

/** When the correcting write happened: the history row the receipt names (audit F10: not the recording time). */
function correctionAt(db: Database, historyId: number): string | null {
  return once(db).query<{ created_at: string }, [number]>('SELECT created_at FROM state_history WHERE id = ?').get(historyId)?.created_at ?? null;
}

/**
 * The verification of one repair outcome on a record. `notes.evidence` names the unit and field; the item's key gives
 * the cited number and sentence digest.
 */
export function verifyRepair(ctx: VerifyContext, findingId: string, notes: FindingNotes, outcome: FindingOutcome): Verification {
  if (!outcome.repair) return 'valid';
  const item = parseItem(findingId);
  if (!item) return 'not_computed';
  const age = ctx.nowMs - sqliteMs(outcome.at);
  const fallback = (): Verification => age >= UNVERIFIED_AFTER_MS ? 'unverified' : 'pending';
  const entry = once(ctx.db).query<{ id: number }, [string, string]>(
    'SELECT id FROM state_entries WHERE entry_id = ? OR entry_id = ? LIMIT 1',
  ).get(`${ctx.forms.canonical}:${entryNumber(outcome.repair.entry_id)}`, `${ctx.forms.name}:${entryNumber(outcome.repair.entry_id)}`);
  if (!entry) return fallback();
  // Audit C6: an owner outcome recorded without a diagnosis takes the routed one.
  const diagnosis = outcome.diagnosis
    ?? (outcome.origin === 'owner' ? notes.outcomes.findLast(o => o.outcome === 'routed')?.diagnosis : undefined);
  if (item.kind === 'l1' && diagnosis === 'content') return 'valid';
  if (diagnosis === 'matching') return verifyMatching(ctx, entry.id, outcome) ?? fallback();
  // Stale-pointer repairs (offered, or a reported item settled as stale_pointer): confirmed starts, or a whole visible
  // v2 fetch for reported items, within the interval that starts at the correcting write.
  const fixedAt = correctionAt(ctx.db, outcome.repair.history_id);
  if (!fixedAt) return fallback();
  const versions = versionsFrom(ctx.db, entry.id, outcome.repair.history_id);
  if (!versions) return fallback();
  const field = notes.evidence.field === 'summary' ? 'summary' : 'content';
  if (field === 'summary') return fallback(); // summary-line delivery is computed offline (§3.7)
  const fails = (content: string) => item.kind === 'stale'
    ? citingSentences(content, item.cited!, ctx.forms.name, ctx.forms.uuid).some(sentence => digest8(sentence) === item.digest)
    : false;
  // The interval runs from the correcting write to the first later write (by sequence) after which the predicate fails
  // again; a start in the failing write's second is outside it (ties are not credited).
  const revisions = new Set<string>([outcome.repair.observed_revision]);
  let endAt: string | null = null;
  for (const [index, version] of versions.entries()) {
    if (index > 0 && (item.kind === 'l1' || fails(version.content))) { endAt = version.at; break; }
    if (item.kind === 'stale') revisions.add(computeObservedRevision(version.content, version.status, version.invalid));
  }
  const list = [...revisions];
  const starts = once(ctx.db).query<{ n: number }, Array<string | number>>(
    `SELECT COUNT(*) AS n FROM injection_log WHERE state_entry_id = ? AND injection_type = 'initial' AND carrier_saved = 1
       AND observed_revision IN (${list.map(() => '?').join(',')}) AND injected_at >= datetime(?) ${endAt ? 'AND injected_at < datetime(?)' : ''}`,
  ).get(entry.id, ...list, fixedAt, ...(endAt ? [endAt] : []));
  if ((starts?.n ?? 0) > 0) return 'delivered';
  if (item.kind === 'l1' && fetchedWhole(ctx, outcome, fixedAt, endAt)) return 'delivered';
  return fallback();
}

/** Sessions whose own reads are the repair's readback, not a delivery: the recording and the attributed session. */
const repairerSessions = (outcome: FindingOutcome) => new Set([outcome.session, outcome.repair?.attributed_session].filter((s): s is string => !!s));

function fetchedWhole(ctx: VerifyContext, outcome: FindingOutcome, fixedAt: string, endAt: string | null): boolean {
  const fromMs = sqliteMs(fixedAt), endMs = endAt ? sqliteMs(endAt) : Number.MAX_SAFE_INTEGER;
  let rows: Array<{ payload_json: string; executor_session_id: string | null }>;
  try {
    rows = once(ctx.db).query<{ payload_json: string; executor_session_id: string | null }, [number, number]>(
      `SELECT payload_json, executor_session_id FROM search_observations WHERE kind = 'fetch' AND payload_version >= 2 AND started_at_ms >= ? AND started_at_ms < ?`,
    ).all(fromMs, endMs);
  } catch { return false; } // no observation table: no fetch witness
  const ids = ownIds(ctx.forms, entryNumber(outcome.repair!.entry_id));
  const repairers = repairerSessions(outcome);
  return rows.some(row => {
    if (row.executor_session_id && repairers.has(row.executor_session_id)) return false;
    try {
      const payload = JSON.parse(row.payload_json) as { requested?: Array<{ canonical_id?: string; returned_visible?: unknown; in_part?: string }> };
      return (payload.requested ?? []).some(r => typeof r.canonical_id === 'string' && ids.has(r.canonical_id)
        && r.returned_visible === true && r.in_part === 'whole');
    } catch { return false; }
  });
}

/**
 * Matching: a later working-agent v2 page presented the target within native limits while title/tags held the value.
 * The page is what the output showed: a ranked row, or (payload v3) a holder-lane row the rendered output held
 * (`delivered`, never merely selected). The status carries no rank and does not say which; a lane-only presentation is
 * the same exposure of the entry, not evidence of where search ranked it.
 * Audit D3: a successor's creation row journals only content, so for a creation the repaired fields are those whose
 * value at creation (reconstructed from the later history) differs from the predecessor's; unknown → both.
 */
function verifyMatching(ctx: VerifyContext, entryPk: number, outcome: FindingOutcome): Verification | null {
  const writes = readWrites(ctx.db, entryPk, null);
  const repair = writes.find(write => write.ids.includes(outcome.repair!.history_id));
  if (!repair) return null;
  let repairsTitle = repair.fields.has('title'), repairsTags = repair.fields.has('tags');
  if (repair.creation) {
    const atCreation = fieldsAfter(ctx.db, entryPk, repair.seq_end, ['title', 'tags']);
    const pred = once(ctx.db).query<{ title: string | null; tags: string | null }, [number]>(
      'SELECT p.title, p.tags FROM state_entries s JOIN state_entries p ON p.id = s.supersedes_id WHERE s.id = ?').get(entryPk);
    repairsTitle = !atCreation || !pred || (atCreation.get('title') ?? null) !== (pred.title ?? null);
    repairsTags = !atCreation || !pred || (atCreation.get('tags') ?? null) !== (pred.tags ?? null);
  }
  // The first later write by sequence that changes a repaired field ends the interval.
  const later = writes.find(write => write.seq_start > repair.seq_end
    && ((repairsTitle && write.fields.has('title')) || (repairsTags && write.fields.has('tags'))));
  const fromMs = sqliteMs(repair.at), endMs = later ? sqliteMs(later.at) : Number.MAX_SAFE_INTEGER;
  const number = entryNumber(outcome.repair!.entry_id);
  let rows: Array<{ payload_json: string; observed_agent_id: string | null; executor_session_id: string | null }>;
  try {
    rows = once(ctx.db).query<{ payload_json: string; observed_agent_id: string | null; executor_session_id: string | null }, [number, number]>(
      `SELECT payload_json, observed_agent_id, executor_session_id FROM search_observations WHERE kind = 'search' AND payload_version >= 2 AND started_at_ms >= ? AND started_at_ms < ?`,
    ).all(fromMs, endMs);
  } catch { return null; } // no observation table: no page witness
  const ids = ownIds(ctx.forms, number);
  const repairers = repairerSessions(outcome);
  for (const row of rows) {
    if (row.observed_agent_id && /state[-_]manager/i.test(row.observed_agent_id)) continue;
    if (row.executor_session_id && repairers.has(row.executor_session_id)) continue;
    try {
      const payload = JSON.parse(row.payload_json) as { page?: Array<{ canonical_id?: string }>; produced?: { utf8_bytes?: number; lines?: number; native_truncation?: { bytes: number; lines: number } | null } };
      const produced = payload.produced;
      const within = !!produced?.native_truncation && (produced.utf8_bytes ?? 0) <= produced.native_truncation.bytes && (produced.lines ?? 0) <= produced.native_truncation.lines;
      const ranked = (payload.page ?? []).some(p => typeof p.canonical_id === 'string' && ids.has(p.canonical_id));
      const lane = laneRowsOf(payload).rows.some(l => l.delivered && l.canonical_id !== null && ids.has(l.canonical_id));
      if (within && (ranked || lane)) return 'delivered';
    } catch { /* unreadable payload: skip */ }
  }
  return null;
}
