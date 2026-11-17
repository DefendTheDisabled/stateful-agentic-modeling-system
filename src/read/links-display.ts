/**
 * CP-stm-128 C5 (§3.8): an entry's links as `sams_get_state` and export show them. Computed at the read from the stored
 * set; nothing is stored about the read, and no file is read or observed (a fetch makes no file observation: v1.1
 * rulings F). Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 *
 * A link shows its relation, its target as written, `at` and `quote` where given, the writer's `checked` and `note` where
 * given (a writer who gives a held link again replaces both, so a fetch that hid `note` would let it be dropped unseen:
 * ruling of 20:14), `recorded`, `carried` where it applies, and for an entry of the fetched entry's own project `target_now`, resolved in
 * that entry's home database as CP-100 resolves cited IDs (resolveOwnNumbers, findReplacements). Another project's
 * entry, a file and a citation get no `target_now`: `sams_links` checks those.
 */
import type { Database } from 'bun:sqlite';
import { contentMarker, parseStoredLinks, type LinkKind, type LinkRelation, type StoredLink } from '../core/entry-links.js';
import { ownIdForms, ownProjectForms, resolveOwnNumbers, type OwnAddressRow } from '../core/citations.js';
import { findReplacements, type Replacement } from '../core/replacement.js';

/** Where an entry of this project that a link names stands now. Its keys are structure; `entry`'s values are words. */
export type TargetNow =
  | { entry: 'current'; status?: 'disputed' | 'eliminated' | 'superseded' }
  | { entry: 'replaced'; via: 'supersede' | 'merge' | null; successor: string | null; current_successor: string | null }
  | { entry: 'not_found' };

export interface FetchedLink {
  rel: LinkRelation; kind: LinkKind;
  entry?: string; file?: string; citation?: string;
  at?: string; quote?: string; checked?: string; note?: string;
  recorded: string;
  carried?: true;
  target_now?: TargetNow;
}

/**
 * §3.5 item 7: the marker of an entry read from a database that predates links (no `links` column), so that it cannot
 * be read as an entry with no links. `unreadable` (builder's word, reported) marks a stored value that is not a list of
 * links, which only an edit outside SAMS can make: the fetch still returns the entry.
 */
export type LinksPart = { items: FetchedLink[] } | { unavailable: 'predates_links' | 'unreadable' };

const SHOWN_STATUS = new Set(['disputed', 'eliminated', 'superseded']);

function asWritten(link: StoredLink): Pick<FetchedLink, 'entry' | 'file' | 'citation'> {
  if (link.kind === 'entry') return { entry: link.written ?? `${link.project}:${link.n}` };
  if (link.kind === 'file') return { file: link.written ?? link.path };
  return { citation: link.text };
}

/**
 * The links part of one fetched row, or undefined when the entry holds none (its output is then unchanged). `row` is
 * the whole `state_entries` row as `SELECT *` read it from `home`: a row without a `links` key came from a database
 * without the column.
 */
export function fetchedLinksPart(home: Database, row: Record<string, unknown>): LinksPart | undefined {
  if (!Object.prototype.hasOwnProperty.call(row, 'links')) return { unavailable: 'predates_links' };
  let stored: StoredLink[];
  try { stored = parseStoredLinks(row.links, String(row.entry_id)); } catch { return { unavailable: 'unreadable' }; }
  if (!stored.length) return undefined;
  const marker = contentMarker(typeof row.content === 'string' ? row.content : '');
  const targets = targetsNow(home, stored);
  return {
    items: stored.map((link, index): FetchedLink => {
      const now = targets.get(index);
      return { rel: link.rel, kind: link.kind, ...asWritten(link),
        ...(link.at !== undefined ? { at: link.at } : {}), ...(link.quote !== undefined ? { quote: link.quote } : {}),
        ...(link.checked !== undefined ? { checked: link.checked } : {}),
        ...(link.note !== undefined ? { note: link.note } : {}), recorded: link.recorded,
        ...(link.given_for !== marker ? { carried: true as const } : {}), ...(now ? { target_now: now } : {}) };
    }),
  };
}

/** `target_now` for each own-project entry link, by its index in the stored set; one address read and one replacement pass. */
function targetsNow(home: Database, links: StoredLink[]): Map<number, TargetNow> {
  const out = new Map<number, TargetNow>();
  const forms = ownProjectForms(home);
  const own = ownIdForms(home, forms); // a stored ID compared with ID forms only, never with the name (final read, H2)
  const indices = links.map((link, index) => ({ link, index }))
    .filter(({ link }) => link.kind === 'entry' && link.n !== undefined && own.has(String(link.project).toLowerCase()));
  if (!indices.length || !forms.canonical) return out;
  const numbers = [...new Set(indices.map(({ link }) => String(link.n)))];
  const rows = resolveOwnNumbers(home, forms, numbers);
  const invalid = [...rows.values()].filter((row): row is OwnAddressRow => !!row && row.invalid_at !== null).map(row => row.id);
  const routes = invalid.length ? findReplacements(home, invalid) : new Map<number, Replacement>();
  const display = (stored: string) => `${forms.name}:${stored.split(':').at(-1)}`;
  for (const { link, index } of indices) {
    const row = rows.get(String(link.n)) ?? null;
    if (!row) { out.set(index, { entry: 'not_found' }); continue; }
    if (row.invalid_at === null) {
      out.set(index, SHOWN_STATUS.has(row.epistemic_status)
        ? { entry: 'current', status: row.epistemic_status as 'disputed' | 'eliminated' | 'superseded' } : { entry: 'current' });
      continue;
    }
    const route = routes.get(row.id);
    out.set(index, { entry: 'replaced', via: route?.immediate?.via ?? null,
      successor: route?.immediate ? display(route.immediate.entry_id) : null,
      current_successor: route?.current ? display(route.current) : null });
  }
  return out;
}

/** Whether any returned entry shows at least one link, carried or not: the call's note then carries the `links` clause. */
export function anyEntryHoldsLinks(entries: readonly Record<string, unknown>[]): boolean {
  return entries.some(entry => {
    const part = entry?.links as LinksPart | undefined;
    return !!part && typeof part === 'object' && 'items' in part && Array.isArray(part.items) && part.items.length > 0;
  });
}
