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
import { readWrites, type FindingNotes, type FindingOutcome, type HistoryWrite } from '../repair/findings.js';
import { citingSentences, digest8, entryNumber, parseItem } from '../repair/keys.js';
import type { OwnProjectForms } from '../core/citations.js';
import { once } from './sql.js';

export type Verification = 'valid' | 'delivered' | 'pending' | 'unverified' | 'not_computed';
export const UNVERIFIED_AFTER_MS = 14 * 24 * 3600 * 1000;

const sqliteMs = (value: string): number => Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
const decoded = (value: string | null | undefined): string | null => value === undefined ? null : value === 'null' ? null : value;

interface Version { at: string; content: string; status: string; invalid: string | null; title: string | null; tags: string | null }

/**
 * The entry's versions at and after `fromAt`, reconstructed from its history (each write boundary's new values over
 * the image before it). Returns null when the history cannot establish the image at `fromAt` (a field journaled
 * as the ambiguous text 'null', or no history row covering the start).
 */
function versionsFrom(db: Database, entryPk: number, fromAt: string): Version[] | null {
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
  const fromMs = sqliteMs(fromAt);
  let started = false;
  for (const write of all) {
    apply(write);
    if (sqliteMs(write.at) < fromMs) continue;
    if (image.content === undefined || image.status === undefined) return null;
    out.push({ at: write.at, content: image.content, status: image.status, invalid: image.invalid ?? null, title: image.title ?? null, tags: image.tags ?? null });
    started = true;
  }
  return started ? out : null;
}

export interface VerifyContext { db: Database; forms: OwnProjectForms; nowMs: number }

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
  const diagnosis = outcome.diagnosis;
  if (item.kind === 'l1' && diagnosis === 'content') return 'valid';
  if (diagnosis === 'matching') return verifyMatching(ctx, entry.id, outcome) ?? fallback();
  // Stale-pointer repairs (offered, or a reported item settled as stale_pointer): confirmed starts, or a whole visible
  // v2 fetch for reported items, within the interval.
  const versions = versionsFrom(ctx.db, entry.id, outcome.at);
  if (!versions) return fallback();
  const field = notes.evidence.field === 'summary' ? 'summary' : 'content';
  if (field === 'summary') return fallback(); // summary-line delivery is computed offline (§3.7)
  const fails = (content: string) => item.kind === 'stale'
    ? citingSentences(content, item.cited!, ctx.forms.name, ctx.forms.uuid).some(sentence => digest8(sentence) === item.digest)
    : false;
  const revisions = new Set<string>([outcome.repair.observed_revision]);
  let endAt: string | null = null;
  for (const version of versions) {
    if (sqliteMs(version.at) > sqliteMs(outcome.at) && (item.kind === 'l1' || fails(version.content))) { endAt = version.at; break; }
    if (item.kind === 'stale') revisions.add(computeObservedRevision(version.content, version.status, version.invalid));
  }
  const list = [...revisions];
  const starts = once(ctx.db).query<{ n: number }, Array<string | number>>(
    `SELECT COUNT(*) AS n FROM injection_log WHERE state_entry_id = ? AND injection_type = 'initial' AND carrier_saved = 1
       AND observed_revision IN (${list.map(() => '?').join(',')}) AND injected_at >= datetime(?) ${endAt ? 'AND injected_at < datetime(?)' : ''}`,
  ).get(entry.id, ...list, outcome.at, ...(endAt ? [endAt] : []));
  if ((starts?.n ?? 0) > 0) return 'delivered';
  if (item.kind === 'l1' && fetchedWhole(ctx, outcome, endAt)) return 'delivered';
  return fallback();
}

function fetchedWhole(ctx: VerifyContext, outcome: FindingOutcome, endAt: string | null): boolean {
  const fromMs = sqliteMs(outcome.at), endMs = endAt ? sqliteMs(endAt) : Number.MAX_SAFE_INTEGER;
  let rows: Array<{ payload_json: string; started_at_ms: number }>;
  try {
    rows = once(ctx.db).query<{ payload_json: string; started_at_ms: number }, [number, number]>(
      `SELECT payload_json, started_at_ms FROM search_observations WHERE kind = 'fetch' AND payload_version >= 2 AND started_at_ms >= ? AND started_at_ms < ?`,
    ).all(fromMs, endMs);
  } catch { return false; } // no observation table: no fetch witness
  const number = entryNumber(outcome.repair!.entry_id);
  return rows.some(row => {
    try {
      const payload = JSON.parse(row.payload_json) as { requested?: Array<{ canonical_id?: string; returned_visible?: unknown; in_part?: string }> };
      return (payload.requested ?? []).some(r => typeof r.canonical_id === 'string' && entryNumber(r.canonical_id) === number
        && r.returned_visible === true && r.in_part === 'whole');
    } catch { return false; }
  });
}

/** Matching: a later working-agent v2 page presented the target within native limits while title/tags held the value. */
function verifyMatching(ctx: VerifyContext, entryPk: number, outcome: FindingOutcome): Verification | null {
  const writes = readWrites(ctx.db, entryPk, outcome.at);
  const repair = writes.find(write => write.history_id === outcome.repair!.history_id);
  if (!repair) return null;
  const repairedTitle = repair.fields.get('title')?.new, repairedTags = repair.fields.get('tags')?.new;
  const later = writes.find(write => write.history_id !== repair.history_id && sqliteMs(write.at) >= sqliteMs(repair.at)
    && ((repairedTitle !== undefined && write.fields.has('title')) || (repairedTags !== undefined && write.fields.has('tags'))));
  const fromMs = sqliteMs(repair.at), endMs = later ? sqliteMs(later.at) : Number.MAX_SAFE_INTEGER;
  const number = entryNumber(outcome.repair!.entry_id);
  let rows: Array<{ payload_json: string; observed_agent_id: string | null }>;
  try {
    rows = once(ctx.db).query<{ payload_json: string; observed_agent_id: string | null }, [number, number]>(
      `SELECT payload_json, observed_agent_id FROM search_observations WHERE kind = 'search' AND payload_version >= 2 AND started_at_ms >= ? AND started_at_ms < ?`,
    ).all(fromMs, endMs);
  } catch { return null; } // no observation table: no page witness
  for (const row of rows) {
    if (row.observed_agent_id && /state[-_]manager/i.test(row.observed_agent_id)) continue;
    try {
      const payload = JSON.parse(row.payload_json) as { page?: Array<{ canonical_id?: string }>; produced?: { utf8_bytes?: number; lines?: number; native_truncation?: { bytes: number; lines: number } | null } };
      const produced = payload.produced;
      const within = !!produced?.native_truncation && (produced.utf8_bytes ?? 0) <= produced.native_truncation.bytes && (produced.lines ?? 0) <= produced.native_truncation.lines;
      if (within && (payload.page ?? []).some(p => typeof p.canonical_id === 'string' && entryNumber(p.canonical_id) === number)) return 'delivered';
    } catch { /* unreadable payload: skip */ }
  }
  return null;
}
