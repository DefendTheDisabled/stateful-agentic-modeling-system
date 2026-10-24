/**
 * CP-stm-100 A-read (§3.3): the own-project entry IDs an entry's stored content cites that are no longer current at the
 * read, resolved in that entry's own (home) database. Computed, never stored; a read changes nothing it returns.
 */
import type { Database } from 'bun:sqlite';
import { ownCitationPattern } from '../core/citations.js';
import { findReplacements, type Replacement } from '../core/replacement.js';
import type { ReadNoteClauses } from '../plugin/read-output.js';
import { READ_NOTE_CITED_CURRENCY, READ_NOTE_UNVERIFIED_CURRENCY } from '../plugin/read-output-text.js';
import { isActiveEntryType } from '../types.js';

export interface CitedNotCurrentItem {
  id: string;
  state: 'superseded' | 'merged' | 'replaced' | 'retired' | 'ruled_out' | 'not_found';
  /** Display ID of the current successor; null when none was found (replaced) or none is recorded (retired). */
  current_successor: string | null;
}

const projectForms = new WeakMap<Database, { name: string; uuid: string | null }>();
function formsOf(db: Database): { name: string; uuid: string | null } {
  let forms = projectForms.get(db);
  if (!forms) {
    const meta = new Map(db.query<{ key: string; value: string }, []>(
      "SELECT key, value FROM project_meta WHERE key IN ('project_name', 'project_uuid', 'project_id')",
    ).all().map(row => [row.key, row.value]));
    const uuid = meta.get('project_uuid') ?? null;
    forms = { name: meta.get('project_name') ?? meta.get('project_id') ?? uuid ?? '', uuid };
    projectForms.set(db, forms);
  }
  return forms;
}

/**
 * The list for one entry, in first-citation order, each ID once; the entry's own ID, current entries and records are
 * not listed. Throws when the database cannot be read: the caller marks the entry `cited_currency_unverified`.
 */
export function citedNotCurrent(db: Database, entryId: string, content: string): CitedNotCurrentItem[] {
  const { name, uuid } = formsOf(db);
  if (!name) return [];
  const own = entryId.split(':').at(-1);
  const numbers: string[] = [];
  for (const match of content.matchAll(ownCitationPattern(name, uuid))) {
    if (match[1] !== own && !numbers.includes(match[1])) numbers.push(match[1]);
  }
  if (!numbers.length) return [];
  const lookup = db.query<{ id: number; entry_id: string; type: string; invalid_at: string | null; epistemic_status: string; injection_priority: string }, [string]>(
    'SELECT id, entry_id, type, invalid_at, epistemic_status, injection_priority FROM state_entries WHERE entry_id = ?',
  );
  const display = (stored: string) => `${name}:${stored.split(':').at(-1)}`;
  const rows = numbers.map(number => (uuid ? lookup.get(`${uuid}:${number}`) : null) ?? lookup.get(`${name}:${number}`));
  // One pass over the replacement chains (old versions of one chain share its walk).
  const invalid = rows.filter(row => !!row && isActiveEntryType(row.type) && row.invalid_at !== null).map(row => row!.id);
  const routes = invalid.length ? findReplacements(db, invalid) : new Map<number, Replacement>();
  const items: CitedNotCurrentItem[] = [];
  numbers.forEach((number, i) => {
    const id = `${name}:${number}`;
    const row = rows[i];
    if (!row || !isActiveEntryType(row.type)) { items.push({ id, state: 'not_found', current_successor: null }); return; }
    if (row.invalid_at === null) {
      if (row.epistemic_status === 'eliminated') items.push({ id, state: 'ruled_out', current_successor: null });
      return;
    }
    const route = routes.get(row.id)!;
    if (!route.immediate) items.push({ id, state: 'retired', current_successor: null });
    else if (!route.current) items.push({ id, state: 'replaced', current_successor: null });
    else items.push({ id, state: route.immediate.via === 'merge' ? 'merged' : 'superseded', current_successor: display(route.current) });
  });
  return items;
}

/**
 * CP-100's clauses of the composed `note` (§3.3): `cited_currency` when any delivered row or entry carries a nonempty
 * `cited_not_current`, `unverified_currency` when any carries `cited_currency_unverified`.
 */
export function citedCurrencyNoteClauses(delivered: readonly Record<string, unknown>[]): ReadNoteClauses {
  return {
    cited_currency: delivered.some(row => Array.isArray(row.cited_not_current) && row.cited_not_current.length > 0) ? READ_NOTE_CITED_CURRENCY : undefined,
    unverified_currency: delivered.some(row => row.cited_currency_unverified === true) ? READ_NOTE_UNVERIFIED_CURRENCY : undefined,
  };
}

/** The fields an entry or search row carries (none when the list is empty): placed immediately before its body. */
export function citedCurrencyFields(db: Database, entryId: string, content: string | null | undefined):
  { cited_not_current?: CitedNotCurrentItem[]; cited_currency_unverified?: true } {
  if (typeof content !== 'string' || content === '') return {};
  try {
    const items = citedNotCurrent(db, entryId, content);
    return items.length ? { cited_not_current: items } : {};
  } catch {
    return { cited_currency_unverified: true };
  }
}
