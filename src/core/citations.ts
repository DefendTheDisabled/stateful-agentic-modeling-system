/**
 * CP-stm-100 C-A6: the one pattern for a project's own entry citations in display form, `<name>:<n>` (and
 * `<uuid>:<n>` when a UUID is given). Every matcher that reads citations in entry text uses it: the session-start
 * currency cues, the task block's named IDs, the read tools' `cited_not_current`, and the start index's cited lane.
 *
 * Boundaries are the cited lane's (CP-stm-085 B4): no letter, digit, `_`, `.` or `-` before the name, and no letter,
 * digit or `_` after the number; the number starts at 1. The name (and UUID) match case-insensitively, so a
 * sentence-initial `State-model:42` is the same citation as `state-model:42` (state-model:1517); the boundary
 * classes already hold both cases and digits have none, so the flag changes only the name. Group 1 is the number.
 * Callers build the address from the configured name, never from the matched text.
 */
import type { Database } from 'bun:sqlite';
import { isActiveEntryType } from '../types.js';

const escapePattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function ownCitationPattern(name: string, uuid?: string | null): RegExp {
  const forms = [...new Set([name, uuid].filter((value): value is string => !!value))].map(escapePattern);
  if (!forms.length) return /(?!)/g;
  return new RegExp(`(?<![A-Za-z0-9_.-])(?:${forms.join('|')}):([1-9][0-9]*)(?![A-Za-z0-9_])`, 'gi');
}

/** A database's own ID forms: display name, UUID, the canonical address prefix and resolveEntryIds' prefix order. */
export interface OwnProjectForms {
  /** project_name, else project_id, else project_uuid ('' when none is recorded). */
  name: string;
  uuid: string | null;
  /** The prefix of the canonical address `<prefix>:<n>` (the UUID, else the name). */
  canonical: string;
  /** project_uuid, project_id, project_name: the order resolveEntryIds tries them in. */
  prefixes: string[];
}

export function ownProjectForms(db: Database): OwnProjectForms {
  const meta = new Map(db.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')",
  ).all().map(row => [row.key, row.value]));
  const prefixes = ['project_uuid', 'project_id', 'project_name'].map(key => meta.get(key)).filter((value): value is string => !!value);
  const uuid = meta.get('project_uuid') || null;
  const name = meta.get('project_name') || meta.get('project_id') || uuid || '';
  return { name, uuid, canonical: uuid ?? name, prefixes };
}

/**
 * CP-stm-128 (final read, H2): this database's own ID forms, lower-cased. A stored link's `project` is an ID, and these
 * are the values it takes for this project: the canonical prefix its own links are stored under, its UUID, and the
 * prefix its entries are keyed by (the UUID, else `project_id`, as the writer keys them; registration uses the same ID).
 * Its name is an alias for raw input and is compared with input only; it is an ID here only where it is one of these.
 */
export function ownIdForms(db: Database, forms: OwnProjectForms = ownProjectForms(db)): Set<string> {
  const keyed = forms.uuid
    ?? db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_id'").get()?.value ?? null;
  return new Set([forms.canonical, forms.uuid, keyed].filter((value): value is string => !!value).map(value => value.toLowerCase()));
}

export interface OwnAddressRow {
  id: number; entry_id: string; type: string; invalid_at: string | null; epistemic_status: string; injection_priority: string;
}

/**
 * CP-stm-114 I1: the one state_entries read resolveOwnNumbers makes: the rows physically present among a set of addresses,
 * by stored entry ID. The default is the original SQL; a caller that can show state_entries unchanged since it last read an
 * address may serve it from memory (read/search-page-memo.ts).
 */
export interface AddressReads {
  present(addresses: readonly string[]): Map<string, OwnAddressRow>;
}

/** The statement behind AddressReads, exported so a memo's miss path runs the identical text. */
export const ADDRESS_PRESENT_SQL = 'SELECT id, entry_id, type, invalid_at, epistemic_status, injection_priority FROM state_entries WHERE entry_id IN (SELECT value FROM json_each(?))';

export function sqlAddressReads(db: Database): AddressReads {
  return {
    present: addresses => new Map(db.query<OwnAddressRow, [string]>(ADDRESS_PRESENT_SQL).all(JSON.stringify(addresses)).map(row => [row.entry_id, row])),
  };
}

/**
 * Own-project entry numbers resolved in one query exactly as resolveEntryIds resolves each canonical address
 * `<canonical>:<n>`: that stored ID, then each of the project's prefixes in order; the first physically present row
 * decides, and a row of an inactive type is no entry (null), like the resolver's not_found. A number present under no
 * address is null. (A number beyond the safe integers, which the resolver calls malformed after its direct lookup, is
 * looked up only at its canonical address.)
 */
export function resolveOwnNumbers(db: Database, forms: OwnProjectForms, numbers: readonly string[], reads?: AddressReads): Map<string, OwnAddressRow | null> {
  const order = (number: string): string[] => {
    const direct = `${forms.canonical}:${number}`;
    if (!Number.isSafeInteger(Number(number))) return [direct];
    return [...new Set([direct, ...forms.prefixes.map(prefix => `${prefix}:${Number(number)}`)])];
  };
  const result = new Map<string, OwnAddressRow | null>();
  if (!numbers.length || !forms.canonical) { for (const number of numbers) result.set(number, null); return result; }
  const addresses = [...new Set(numbers.flatMap(order))];
  const present = (reads ?? sqlAddressReads(db)).present(addresses);
  for (const number of numbers) {
    const row = order(number).map(address => present.get(address)).find(found => !!found);
    result.set(number, row && isActiveEntryType(row.type) ? row : null);
  }
  return result;
}
