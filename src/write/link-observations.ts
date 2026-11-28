/**
 * CP-stm-128 C6 (§3.2 Observations, §3.3 Caps, §3.7 Limits): what SAMS sees at the targets of the links a write gave,
 * added to the write result by the tool handlers after the write function returns (only they hold the project folder).
 * An observation reports what was seen at the time of the call; it never says that a link was reviewed, or that words
 * support an entry. Author: Partner-Opus 2026-11-16.
 *
 * - Which links: those the write gave (a `links` list, a `links_change` `add`), recorded by the write function with the
 *   result (`linksToObserve`). Carried links are not checked; the write function already lists them `not_checked: carried`.
 * - Entry targets: `current` (with `status` when disputed, eliminated or superseded), `replaced` (with `via`,
 *   `successor`, `current_successor`), `not_found` or `project_unreachable`; `last_changed` by the event rule of
 *   readSnapshotData; with `checked`, `after_check` lists what changed after it; with `quote`, its count in the named
 *   version's text. Another project's entry is read through a read lease of that project, closed before return.
 * - File targets: the locator check (files/locator-check.ts) against the home project's folder.
 * - Citations: `not_checkable`.
 * - Limits: one time budget for the call, checked before each target and as findReplacements' stop; the file cap of the
 *   locator check. A fault in one link's check is `not_checked: fault` for that link; a fault outside them marks every
 *   listed link so. Nothing here can fail a stored write.
 * - Order: `added` and `given` list the links whose observation is not clean first, then in stored order (§3.3 Caps).
 */
import type { Database } from 'bun:sqlite';
import {
  linksToObserve, listedAdded, listedGiven, type LinksResult, type LinksToObserve, type StoredLink,
} from '../core/entry-links.js';
import { ownIdForms, ownProjectForms, resolveOwnNumbers, type OwnProjectForms } from '../core/citations.js';
import { findReplacements, type Replacement } from '../core/replacement.js';
import { eventTimeMs } from '../core/entry-events.js';
import { openSearchProject } from '../core/search-scope.js';
import { resolveTargetProject } from '../core/federation.js';
import { FinalizingDatabase } from '../core/database.js';
import {
  countOccurrences, fileCheckSession, foldForQuote, nodeLocatorFs, WRITE_FILE_CHECK_LIMITS,
  type FileCheckLimits, type FileCheckSession, type FileObservation, type LocatorFs, type NotCheckedReason,
} from '../files/locator-check.js';
import { LINK_DATES_NOTE } from '../plugin/read-output-text.js';
import { rootExclusionsFrom } from '../core/root-exclusions.js';

/** §3.2's entry outcomes. Keys are structure; the values of `entry`, `status`, `via`, `after_check` and `quote` are words. */
export type EntryObservation =
  | { entry: 'current'; status?: 'disputed' | 'eliminated' | 'superseded'; last_changed: string; after_check?: AfterCheck[]; quote?: QuoteOutcome }
  | { entry: 'replaced'; via: 'supersede' | 'merge' | null; successor: string | null; current_successor: string | null;
      last_changed: string; after_check?: AfterCheck[]; quote?: QuoteOutcome }
  | { entry: 'not_found' | 'project_unreachable' };
export type AfterCheck = 'revised' | 'status_changed' | 'replaced';
export type QuoteOutcome = 'present_once' | 'present_more_than_once' | 'not_present';
export type LinkObservation = EntryObservation | FileObservation | { citation: 'not_checkable' } | { not_checked: NotCheckedReason };

/** What one write's observation needs; built only when the write gave links. */
export interface LinkObservationContext {
  /** The written entry's home database, read after the write committed: this project's, or the target's. */
  home: Database;
  /** The home project's folder: file links resolve against it. */
  root: string;
  /** The registry, for entry targets in other projects; null when there is none. */
  federationDb: Database | null | undefined;
  fs?: LocatorFs;
  /** Milliseconds; the time budget is measured on it. */
  now?: () => number;
  limits?: FileCheckLimits;
  /** Design audit SAMS-03: the home's excluded folders inside `root`; a file link there is `outside_project`. */
  rootExclusions?: readonly string[];
  /** Closes what building the context opened (a target project's read connection). */
  close?: () => void;
}

/**
 * The context a tool handler builds: this project's database and folder, or, on a `target_project` write, a read
 * connection to the target's database (closed after the check) and the target's registered folder.
 */
export function handlerObservationContext(own: { db: Database; projectPath: string; federationDb: Database | null | undefined },
  targetProject: string | undefined): LinkObservationContext {
  const excluded = (root: string) => { const found = rootExclusionsFrom(own.db, root); return found.length ? { rootExclusions: found } : {}; };
  if (!targetProject) return { home: own.db, root: own.projectPath, federationDb: own.federationDb, ...excluded(own.projectPath) };
  const target = own.federationDb ? resolveTargetProject(own.federationDb, targetProject) : null;
  if (!target) throw new Error('the target project cannot be resolved for its link checks');
  const rootExclusions = excluded(target.path);
  const home = new FinalizingDatabase(target.dbPath, { readonly: true });
  try { home.exec('PRAGMA busy_timeout = 2000'); } catch (error) { home.close(); throw error; }
  return { home, root: target.path, federationDb: own.federationDb, ...rootExclusions, close: () => home.close() };
}

let testDefaults: Partial<Pick<LinkObservationContext, 'fs' | 'now' | 'limits'>> = {};
/** Tests only: the facade, clock and limits a handler-built context uses; no argument restores the defaults. */
export function setLinkObservationDefaultsForTests(next: Partial<Pick<LinkObservationContext, 'fs' | 'now' | 'limits'>> = {}): void {
  testDefaults = next;
}

const SHOWN_STATUS = new Set(['disputed', 'eliminated', 'superseded']);

/** §3.3 Caps: an observation is clean when it is one of these; every other observation, every not_checked included, is not. */
export function isCleanObservation(observed: LinkObservation | undefined): boolean {
  if (!observed) return false;
  if ('citation' in observed) return true;
  if ('file' in observed) return observed.file === 'found' || (observed.file === 'present_once' && !('lossy_decode' in observed));
  if ('entry' in observed) {
    if (observed.entry !== 'current' || 'status' in observed || 'after_check' in observed) return false;
    return observed.quote === undefined || observed.quote === 'present_once';
  }
  return false;
}

/**
 * Adds observations to a write result's `added` and `given` items, when the write gave links. `context` is built only
 * then. Returns the result; never throws.
 */
export async function observeWriteLinks<T extends object>(result: T, context: () => Promise<LinkObservationContext> | LinkObservationContext): Promise<T> {
  let links: LinksResult | undefined;
  let pending: LinksToObserve | undefined;
  try {
    links = (result as { links?: LinksResult } | null)?.links;
    pending = linksToObserve(links);
  } catch {
    return result; // nothing found to observe: the write's own result stands as returned
  }
  if (!links || !pending) return result;
  let observations: Map<StoredLink, LinkObservation>;
  let ctx: LinkObservationContext | undefined;
  try {
    ctx = await context();
    observations = await observe(pending, ctx);
  } catch {
    observations = new Map([...pending.added, ...pending.given].map(link => [link, { not_checked: 'fault' } as const]));
  } finally {
    try { ctx?.close?.(); } catch { /* a read connection that will not close is no fault of the write */ }
  }
  try {
    apply(links, pending, observations);
  } catch {
    // The lists as the write function built them stand, each item marked: the check failed, not the link.
    for (const item of [...(links.added ?? []), ...(links.given ?? [])]) item.observed = { not_checked: 'fault' };
  }
  return result;
}

/** Puts each observation on its item, re-selects the twelve listed (not clean first, then stored order), adds the dates note. */
function apply(links: LinksResult, pending: LinksToObserve, observations: Map<StoredLink, LinkObservation>): void {
  const order = (list: StoredLink[]) => list
    .map((link, index) => ({ link, index, clean: isCleanObservation(observations.get(link)) }))
    .sort((a, b) => Number(a.clean) - Number(b.clean) || a.index - b.index)
    .map(entry => entry.link);
  if (links.added) links.added = listedAdded(order(pending.added), link => observations.get(link));
  if (links.given) links.given = listedGiven(order(pending.given), link => observations.get(link));
  const listed = [...(links.added ?? []), ...(links.given ?? [])];
  if (listed.some(item => item.observed && 'last_changed' in item.observed)) links.dates_note = LINK_DATES_NOTE;
}

/** One database an entry target is read in: the home, or a lease of another project; null when it cannot be read. */
export interface EntryHome {
  db: Database;
  forms: OwnProjectForms;
  targets?: TargetMemo;
  /** The prefix successor addresses print with; default the project's own name (sams_links supplies its rule, F4). */
  prefix?: string;
}

async function observe(pending: LinksToObserve, ctx: LinkObservationContext): Promise<Map<StoredLink, LinkObservation>> {
  const out = new Map<StoredLink, LinkObservation>();
  const ordered = pending.ordered;
  // changed_again: the written entry was revised, or replaced, after this write and before its check.
  const now = ctx.now ?? testDefaults.now ?? (() => performance.now());
  const row = ctx.home.query<{ version: number; invalid_at: string | null }, [string]>(
    'SELECT version, invalid_at FROM state_entries WHERE entry_id = ?').get(pending.entry_id);
  if (!row || row.version !== pending.version || row.invalid_at !== null) {
    for (const link of ordered) out.set(link, { not_checked: 'changed_again' });
    return out;
  }
  const files: FileCheckSession = fileCheckSession(ctx.root, ctx.fs ?? testDefaults.fs ?? await nodeLocatorFs(), now,
    ctx.limits ?? testDefaults.limits ?? WRITE_FILE_CHECK_LIMITS, ctx.rootExclusions?.length ? { rootExclusions: ctx.rootExclusions } : {});
  const homeForms = ownProjectForms(ctx.home);
  const own = ownIdForms(ctx.home, homeForms); // a stored ID compared with ID forms only, never with the name (final read, H2)
  const ownHome: EntryHome = { db: ctx.home, forms: homeForms, targets: new Map() };
  const homes = new Map<string, EntryHome | null>();
  const leases: Database[] = [];
  const entryHome = (project: string): EntryHome | null => {
    const key = project.toLowerCase();
    if (own.has(key)) return ownHome;
    if (homes.has(key)) return homes.get(key)!;
    let found: EntryHome | null = null;
    try {
      const registration = ctx.federationDb?.query<{ id: string; name: string; path: string; db_relative: string }, [string]>(
        'SELECT id, name, path, db_relative FROM projects WHERE active = 1 AND lower(id) = lower(?)').get(project);
      if (registration) {
        const lease = openSearchProject({ ...registration, home: false, given: registration.id, result_id: registration.id },
          ctx.federationDb ?? undefined);
        if (lease) { leases.push(lease.db); found = { db: lease.db, forms: ownProjectForms(lease.db), targets: new Map() }; }
      }
    } catch { found = null; }
    homes.set(key, found);
    return found;
  };
  try {
    for (const link of ordered) {
      if (files.timeSpent()) { out.set(link, { not_checked: 'time' }); continue; }
      try {
        if (link.kind === 'citation') out.set(link, { citation: 'not_checkable' });
        else if (link.kind === 'file') out.set(link, await files.check({ path: link.path!, ...(link.quote !== undefined ? { quote: link.quote } : {}) }));
        else {
          const home = entryHome(String(link.project));
          out.set(link, home ? observeEntry(home, link, files.timeSpent) : { entry: 'project_unreachable' });
        }
      } catch {
        out.set(link, { not_checked: 'fault' });
      }
    }
  } finally {
    for (const db of leases) { try { db.close(); } catch { /* best effort */ } }
  }
  return out;
}

/** What a call reads once per entry target (audit F6): its row, its change events and, once walked, its replacement. */
interface TargetFacts {
  row: { id: number; content: string; created_at: string; invalid_at: string | null; epistemic_status: string } | null;
  events: TargetEvents | null;
  route?: Replacement;
}
/**
 * A home's per-call memo of its entry targets, by number: each distinct target is read once in a call (its row, its whole
 * change history, its replacement walk) and every link naming it reuses that reading. A home object lives for one
 * call, so the memo does too; a home without one reads afresh.
 */
export type TargetMemo = Map<string, TargetFacts>;

function targetFacts(home: EntryHome, n: string): TargetFacts {
  const memo = home.targets;
  const known = memo?.get(n);
  if (known) return known;
  const resolved = resolveOwnNumbers(home.db, home.forms, [n]).get(n) ?? null;
  const row = resolved ? home.db.query<NonNullable<TargetFacts['row']>, [number]>(
    'SELECT id, content, created_at, invalid_at, epistemic_status FROM state_entries WHERE id = ?').get(resolved.id) ?? null : null;
  const facts: TargetFacts = { row, events: row ? entryEvents(home.db, row.id, row.created_at) : null };
  memo?.set(n, facts);
  return facts;
}

/** The target row of an entry link, read in its home: the row the address resolves to, as resolveEntryIds resolves it. */
export function observeEntry(home: EntryHome, link: StoredLink, timeSpent: () => boolean): EntryObservation | { not_checked: 'time' } {
  const facts = targetFacts(home, String(link.n));
  const row = facts.row;
  if (!row || !facts.events) return { entry: 'not_found' };
  const checkedAt = link.checked !== undefined ? eventTimeMs(link.checked.trim()) : null;
  const events = facts.events;
  const lastChanged = events.latest === null ? 'unknown' : new Date(events.latest).toISOString().slice(0, 10);
  const after: AfterCheck[] = [];
  if (checkedAt !== null) {
    if (events.revised.some(at => at > checkedAt)) after.push('revised');
    if (events.statusChanged.some(at => at > checkedAt)) after.push('status_changed');
    const retired = row.invalid_at !== null ? eventTimeMs(row.invalid_at) : null;
    if (retired !== null && retired > checkedAt) after.push('replaced');
  }
  const tail = {
    last_changed: lastChanged,
    ...(after.length ? { after_check: after } : {}),
    ...(link.quote !== undefined ? { quote: quoteOutcome(row.content, link.quote) } : {}),
  };
  if (row.invalid_at === null) {
    return { entry: 'current', ...(SHOWN_STATUS.has(row.epistemic_status) ? { status: row.epistemic_status as 'disputed' } : {}), ...tail };
  }
  const route = facts.route ?? findReplacements(home.db, [row.id], { shouldStop: timeSpent }).get(row.id);
  if (!route) return { not_checked: 'time' };
  facts.route = route;
  const display = (stored: string) => `${home.prefix ?? home.forms.name}:${stored.split(':').at(-1)}`;
  return { entry: 'replaced', via: route.immediate?.via ?? null, successor: route.immediate ? display(route.immediate.entry_id) : null,
    current_successor: route.current ? display(route.current) : null, ...tail };
}

function quoteOutcome(content: string, quote: string): QuoteOutcome {
  const count = countOccurrences(foldForQuote(content), foldForQuote(quote));
  return count === 0 ? 'not_present' : count === 1 ? 'present_once' : 'present_more_than_once';
}

/** `sams_links`' walk back through an entry's earlier versions stops at this many (§3.7 History walk back). */
export const LINK_HISTORY_ROWS = 200;

/** A target's change events, read once: the instants of its revisions and of its status changes, and the latest event. */
export interface TargetEvents { latest: number | null; revised: number[]; statusChanged: number[] }

/**
 * One target's change events by readSnapshotData's event rule (injection/snapshot-data.ts), over its whole recorded
 * history (audit F6; no cap): created (its created_at, or else its initial content row), revised (a later content
 * change), status changed (an epistemic_status change other than the retirement a replacement writes).
 * - `latest` is the latest of them by instant, as session start computes it, ignoring any later than `selectedMs`
 *   (default now); sequence order is not taken as time order. null when none has a time.
 * - `revised` and `statusChanged` hold every such event's instant, for `after_check` against a link's `checked`.
 */
export function entryEvents(db: Database, id: number, createdAt: string, selectedMs: number = Date.now()): TargetEvents {
  const created = eventTimeMs(createdAt);
  let createdKnown = created !== null;
  const revised: number[] = [];
  const statusChanged: number[] = [];
  let latest: number | null = created !== null && created <= selectedMs ? created : null;
  const history = db.query<{ field_changed: string; created_at: string; initial_content: number; retirement_status: number }, [number]>(`
    SELECT sh.field_changed, sh.created_at,
           (sh.field_changed = 'content' AND sh.old_value IS NULL) AS initial_content,
           (sh.field_changed = 'epistemic_status' AND sh.new_value = 'superseded' AND se.invalid_at IS NOT NULL) AS retirement_status
    FROM state_history sh JOIN state_entries se ON se.id = sh.state_entry_id
    WHERE sh.state_entry_id = ? AND sh.field_changed IN ('content', 'epistemic_status') AND sh.old_value IS NOT sh.new_value
    ORDER BY sh.sequence_number
  `);
  for (const record of history.iterate(id)) {
    const at = eventTimeMs(record.created_at);
    if (at === null) continue;
    if (record.initial_content) {
      // Initial history witnesses creation, never a revision; it stands in only when created_at gave no time.
      if (!createdKnown) {
        createdKnown = true;
        if (at <= selectedMs) latest = latest === null ? at : Math.max(latest, at);
      }
    } else if (!record.retirement_status) {
      (record.field_changed === 'content' ? revised : statusChanged).push(at);
      if (at <= selectedMs) latest = latest === null ? at : Math.max(latest, at);
    }
  }
  return { latest, revised, statusChanged };
}
