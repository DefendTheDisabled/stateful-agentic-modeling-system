/**
 * CP-stm-128 C9 (§3.4, §3.6, §3.7): `sams_links`, which follows the links agents record on entries. Three questions:
 * forward from an entry (what it relies on and conflicts with, and with `depth` what those rely on in turn); reverse
 * from an entry or a project file (which entries' links name it, and with `depth` what relies on those in turn); gaps
 * over a scope (entries recording no `relies_on`, recording a conflict, holding carried links, or, with `problems`,
 * whose links report a problem). Author: Partner-Opus 2026-11-16.
 *
 * - Reads the stored column only: no text scan, no reader. Reverse reads current entries of an active type, one
 *   statement per project and level; gaps reads every entry of its scope, one statement per project, with no join on
 *   the links, so that entries holding none are listed.
 * - The first step is complete: its listing is never cut and pages in full. Deeper levels keep at most 50 entries each,
 *   by project name then entry number, and say what they left out and under which entries of the level before.
 * - Counts are the only cuts the result itself makes. The time budget stops deeper levels and the remaining checks
 *   (`not_checked: time`); the handler turns a time cut on a result that would page into an error with no part (ruling
 *   H), so a continuation re-run on unchanged state yields the same bytes.
 * - Observations are those of a write (write/link-observations.ts): forward rows observe entries always, files only
 *   with `check_files`, citations never (`not_checkable`); reverse rows observe file links with `check_files`; gaps
 *   observes every link only with `problems`. One file cap and one clock for the whole call, across projects.
 * - Other projects are read through read leases, closed before return. A project whose database predates links is
 *   named under `coverage.links_unavailable`, never treated as holding no links.
 */
import type { Database } from 'bun:sqlite';
import { ValidationError } from '../errors.js';
import {
  contentMarker, linkTargetAsWritten, lookupRegistry, type LinkRelation, type StoredLink,
} from '../core/entry-links.js';
import { ownIdForms, ownProjectForms, resolveOwnNumbers } from '../core/citations.js';
import { findReplacements } from '../core/replacement.js';
import { openSearchProject, resolveSearchScope, type SearchProject } from '../core/search-scope.js';
import { normaliseFilePath } from '../files/scope.js';
import {
  fileCheckSession, foldForQuote, nodeLocatorFs, NAVIGATION_FILE_CHECK_LIMITS,
  type FileCheckLimits, type FileCheckSession, type LocatorFs, type SharedFileBudget,
} from '../files/locator-check.js';
import { observeEntry, LINK_HISTORY_ROWS, type EntryHome, type LinkObservation } from '../write/link-observations.js';
import { isCurrentStartRow } from '../injection/snapshot-data.js';
import { entryFilterSql } from './search.js';
import { ENTRY_TYPES, isActiveEntryType, type SearchInput } from '../types.js';
import { LINK_DATES_NOTE } from '../plugin/read-output-text.js';
import { rootExclusionsFrom } from '../core/root-exclusions.js';

// ─── Texts (§3.5 item 14, `sams_links`' refusals) ───────────────────────────────────────────────────────────────

export const LINKS_TOOL_MESSAGES = {
  oneQuestion: 'Give exactly one of `entry_id`, `target` or `gaps`.',
  depthRange: '`depth` is 1 to 8.',
  depthWithGaps: '`depth` follows links from `entry_id` or `target`; `gaps` lists entries and follows nothing.',
  quoteWithoutTarget: '`quote` narrows a `target` lookup; give `target` with it.',
  pathAcrossProjects: 'A path belongs to one project. Name the project with `project_ids`, or leave project selection out for this project.',
  notATarget: "`target` takes an entry ('<project>:<n>') or a path in the project. An outside source is cited in more than one form, so it cannot be looked up here; `sams_search` finds entries whose text names it.",
  noEntry: (address: string) => `No entry '${address}'.`,
  unreachable: (address: string) => `'${address}' is in a project that cannot be read now.`,
  timeLimit: 'This lookup did not finish within its time limit, and a result in several parts cannot be cut part-way. Narrow it: a smaller scope, fewer projects or a lower depth.',
  // Builder's text, not §3.5's (the Principal's reversal of stage-5 choice 9), accepted by session 5 (ISC 19482): a key
  // `gaps` does not declare is refused, because a dropped filter answers a wider question than the one asked.
  gapsUnknownField: (field: string) => `\`gaps\`: unknown field \`${field}\`. It has \`type\`, \`section\`, \`tags\` and \`problems\`.`,
  // Session 5's text (ISC 19482, item 6): a project name the registry gives to more than one project, given as input.
  // Its example names two IDs; three or more are listed "'a', 'b' or 'c'" (the builder's extension).
  ambiguousName: (address: string, name: string, ids: string[], n: string) => {
    const options = ids.map(id => `'${id}:${n}'`);
    const listed = options.length < 2 ? options.join('') : `${options.slice(0, -1).join(', ')} or ${options.at(-1)}`;
    return `'${address}': more than one registered project is named '${name}'. Name the one you mean by its project ID: ${listed}.`;
  },
} as const;

/**
 * The coverage key of a gaps listing with `problems` that counts links whose outcome is not a problem and is not plain
 * (see `countInconclusive`): in each case counted, the check could not say whether there is a problem. Session 5's
 * name (ISC 19482), replacing the 18:34 working name `not_listed`.
 */
export const LINKS_COVERAGE_INCONCLUSIVE = 'inconclusive';

/** The fields `gaps` declares; any other is refused, by the tool's schema and again here for callers that bypass it. */
export const GAPS_FIELDS = ['type', 'section', 'tags', 'problems'] as const;

/** The paging time error (§3.4, ruling H): a business error of its own, returned instead of any part. */
export class LinksTimeLimitError extends Error {
  readonly code = 'LINKS_TIME_LIMIT';
  constructor() { super(LINKS_TOOL_MESSAGES.timeLimit); this.name = 'LinksTimeLimitError'; }
}

// ─── Arguments, limits and output ──────────────────────────────────────────────────────────────────────────────

export interface LinksQuery {
  entry_id?: string;
  target?: string;
  quote?: string;
  depth?: number;
  gaps?: { type?: string; section?: string; tags?: string[]; problems?: boolean };
  check_files?: boolean;
  project_ids?: string[];
  project_group?: string;
  cross_project?: boolean;
}

export interface LinksLimits {
  /** Entries kept per level beyond the first (§3.7 Breadth). */
  breadth: number;
  /** Distinct files read per call, file size and the time budget (§3.7). */
  files: FileCheckLimits;
}
export const LINKS_LIMITS: LinksLimits = { breadth: 50, files: NAVIGATION_FILE_CHECK_LIMITS };

export interface LinksContext {
  /** This project's database, its folder and the registry. */
  db: Database;
  projectPath: string | undefined;
  federationDb: Database | null | undefined;
  fs?: LocatorFs;
  now?: () => number;
  limits?: LinksLimits;
  /** Windows path rules for file checks (files/locator-check.ts); default this process's platform. */
  windows?: boolean;
}

export type GapKind = 'no relies_on' | 'conflicts_with' | 'carried' | 'problem';

export interface LinksRow {
  level?: number;
  from: string;
  gap?: GapKind;
  rel?: LinkRelation;
  kind?: StoredLink['kind'];
  target?: string;
  at?: string;
  quote?: string;
  checked?: string;
  note?: string;
  recorded?: string;
  carried?: true;
  earlier_version_of?: string;
  observed?: LinkObservation;
}

export interface LinksLevel { level: number; entries: number; links: number }
export type LinksTruncation = { level: number; left_out: number; from: string[] } | { level: number; by: 'time' };

export interface LinksResult {
  operation: 'forward' | 'reverse' | 'gaps';
  entry?: Record<string, unknown>;
  target?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  coverage: Record<string, unknown>;
  levels?: LinksLevel[];
  truncated?: LinksTruncation[];
  ignored?: Record<string, unknown>;
  first_page_only: true;
  rows: LinksRow[];
}

/** What the handler needs to decide whether a time cut may stand (§3.4): the result and whether time cut it. */
export interface LinksOutcome { result: LinksResult; cutByTime: boolean }

// ─── Validation (§3.6) ─────────────────────────────────────────────────────────────────────────────────────────

const ENTRY_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_.-]*:[1-9][0-9]*$/;

function validate(input: LinksQuery): 'forward' | 'reverse' | 'gaps' {
  const asked = [input.entry_id !== undefined, input.target !== undefined, input.gaps !== undefined].filter(Boolean).length;
  if (asked !== 1) throw new ValidationError(LINKS_TOOL_MESSAGES.oneQuestion, 'entry_id');
  if (input.depth !== undefined) {
    if (input.gaps !== undefined) throw new ValidationError(LINKS_TOOL_MESSAGES.depthWithGaps, 'depth');
    if (!Number.isInteger(input.depth) || input.depth < 1 || input.depth > 8) throw new ValidationError(LINKS_TOOL_MESSAGES.depthRange, 'depth');
  }
  if (input.quote !== undefined && input.target === undefined) throw new ValidationError(LINKS_TOOL_MESSAGES.quoteWithoutTarget, 'quote');
  if (input.gaps !== undefined && input.gaps !== null && typeof input.gaps === 'object') {
    const unknown = Object.keys(input.gaps).find(key => !(GAPS_FIELDS as readonly string[]).includes(key));
    if (unknown !== undefined) throw new ValidationError(LINKS_TOOL_MESSAGES.gapsUnknownField(unknown), 'gaps');
  }
  return input.entry_id !== undefined ? 'forward' : input.target !== undefined ? 'reverse' : 'gaps';
}

// ─── Projects read in one call ─────────────────────────────────────────────────────────────────────────────────

interface Project extends EntryHome {
  /** The registry ID (this project's canonical form for the home). */
  id: string;
  /** The project's name as the result shows it (its own project_name, as entry addresses elsewhere show it). */
  name: string;
  /** Its folder: file links resolve against it. */
  root: string | null;
  /** Whether its state_entries has the links column (probed, never assumed). */
  hasLinks: boolean;
  /** The lower-cased forms a stored link may carry as its `project`: registry ID, canonical form, UUID. */
  keys: string[];
  /** The prefix its entry addresses are printed with (`ProjectNames`): the caller's own name, else a registry name that resolves back to it alone, else its ID. */
  prefix: string;
  /** Its label in coverage lists: the printed name, or `<name> (<id>)` when it is printed by ID. */
  label: string;
}

function projectOf(db: Database, id: string, fallbackName: string, root: string | null, names: ProjectNames, keys?: Set<string>): Project {
  const forms = ownProjectForms(db);
  const ids = keys ? [...keys] : [...new Set([id, forms.canonical, ...(forms.uuid ? [forms.uuid] : [])].filter(Boolean).map(key => key.toLowerCase()))];
  const name = forms.name || fallbackName;
  // `targets`: each entry target read in this project is read once per call and reused (audit F6).
  return { db, forms, id, name, root, hasLinks: hasLinksColumn(db), keys: ids, targets: new Map(),
    prefix: names.prefix(id), label: names.label(id, name) };
}

/** The caller's own project as the two lookups see it (final read, H2): raw-input aliases, and the ID forms a stored link uses. */
interface HomeIdentity {
  /** Every own form an address prefix may give (UUID, project ID, name, canonical form), lower-cased: input only. */
  aliases: Set<string>;
  /** The ID forms a stored link's `project` takes for this project (`ownIdForms`), lower-cased. */
  ids: Set<string>;
  /** The caller's own current name, and the ID form its own links are stored under. */
  name: string;
  canonical: string;
}

/** What an address prefix names: the caller's own project, a registered project by ID, or why neither. */
type PrefixAnswer = { home: true } | { id: string } | null | 'unreachable' | { ambiguous: string[] };

/**
 * The one resolution of an address prefix (final read, section 2). The caller's own forms come first, so its own name
 * reaches its own project even where another registered project shares it (rule 25); otherwise the one active
 * registered project of that name or ID, which is the caller's own when its ID is one of the caller's ID forms. null
 * when the registry was read and names none; the matching IDs when it gives the prefix to more than one; 'unreachable'
 * when it cannot answer. The input path (`resolveAddress`) and the printing check (`ProjectNames`) both call it.
 */
function resolvePrefix(prefix: string, home: HomeIdentity, federationDb: Database | null | undefined): PrefixAnswer {
  if (home.aliases.has(prefix.toLowerCase())) return { home: true };
  const answer = lookupRegistry(federationDb, prefix);
  if (answer.status === 'unresolved') return null;
  if (answer.status === 'ambiguous') return { ambiguous: answer.ids };
  if (answer.status !== 'resolved') return 'unreachable';
  return home.ids.has(answer.id.toLowerCase()) ? { home: true } : { id: answer.id };
}

/**
 * How a project is named in the output (final read, section 2, replacing the earlier rules): an entry address the tool
 * prints, given back as `entry_id` by the same caller, reaches the entry the stored link names, by project ID and number.
 * The prefix is the first of these that the input path reads back as that same project, through the address pattern and
 * then `resolvePrefix`, compared by project ID:
 * 1. its name: the caller's own current name for its own project; the registry's name for another;
 * 2. its ID: for its own project, the ID form its own links are stored under; for another, its registry ID.
 * Where neither reads back it is printed by that ID, which then does not reach it from this caller (a stated limit).
 * A project's identity is its stored ID, compared only with IDs (H2): the caller's own name is an input alias, not an
 * ID. Coverage labels give the name, and `<name> (<id>)` for a project printed by ID. One answer per project per call.
 */
class ProjectNames {
  readonly #answers = new Map<string, { prefix: string; name: string | null }>();
  constructor(private readonly federationDb: Database | null | undefined, private readonly home: HomeIdentity) {}
  /** Whether `<prefix>:<n>`, given back as `entry_id`, reaches the project `target` (the caller's own, or a registry ID). */
  #readsBack(prefix: string, target: { home: true } | { id: string }): boolean {
    if (!ENTRY_ADDRESS.test(`${prefix}:1`)) return false;
    const answer = resolvePrefix(prefix, this.home, this.federationDb);
    if (answer === null || answer === 'unreachable' || 'ambiguous' in answer) return false;
    if ('home' in answer) return 'home' in target;
    return 'id' in target && answer.id.toLowerCase() === target.id.toLowerCase();
  }
  /** The prefix an entry address of the project with this stored ID is printed with, and the name known for it. */
  #answer(id: string): { prefix: string; name: string | null } {
    const key = id.toLowerCase();
    let answer = this.#answers.get(key);
    if (answer !== undefined) return answer;
    if (this.home.ids.has(key)) {
      const prefix = [this.home.name, this.home.canonical].find(form => !!form && this.#readsBack(form, { home: true }));
      answer = { prefix: prefix ?? (this.home.canonical || id), name: this.home.name || null };
    } else {
      answer = { prefix: id, name: null };
      try {
        const row = this.federationDb?.query<{ id: string; name: string | null }, [string]>(
          'SELECT id, name FROM projects WHERE active = 1 AND lower(id) = lower(?)').get(id);
        if (row) {
          const prefix = [row.name, row.id].find(form => !!form && this.#readsBack(form, { id: row.id }));
          answer = { prefix: prefix ?? row.id, name: row.name || null };
        }
      } catch { answer = { prefix: id, name: null }; }
    }
    this.#answers.set(key, answer);
    return answer;
  }
  prefix(id: string): string { return this.#answer(id).prefix; }
  /** A coverage label: the printed name, or `<name> (<id>)` for a project printed by ID; `fallbackName` where the registry gives none. */
  label(id: string, fallbackName?: string | null): string {
    const { prefix, name } = this.#answer(id);
    const known = name ?? fallbackName ?? null;
    if (known && prefix.toLowerCase() === known.toLowerCase()) return prefix;          // printed by name
    return known && known.toLowerCase() !== prefix.toLowerCase() ? `${known} (${prefix})` : prefix;
  }
}

class Projects {
  readonly home: Project;
  readonly names: ProjectNames;
  readonly #identity: HomeIdentity;
  /** Projects by stored ID (lower-cased): the caller's own ID forms, and registered projects opened in this call (H2: never by an input alias). */
  readonly #byId = new Map<string, Project | null>();
  readonly #leases: Database[] = [];
  constructor(private readonly ctx: LinksContext) {
    const forms = ownProjectForms(ctx.db);
    const ids = ownIdForms(ctx.db, forms);
    this.#identity = {
      aliases: new Set([forms.canonical, ...forms.prefixes].filter(Boolean).map(key => key.toLowerCase())),
      ids, name: forms.name, canonical: forms.canonical,
    };
    this.names = new ProjectNames(ctx.federationDb, this.#identity);
    this.home = projectOf(ctx.db, forms.canonical, 'local', ctx.projectPath ?? null, this.names, ids);
    for (const id of ids) this.#byId.set(id, this.home);
  }
  /**
   * The project an address prefix names (`resolvePrefix`), opened: this project, or the one active registered project
   * of that name or ID. null when the registry was read and names none; the matching IDs when it gives the name to more
   * than one project; 'unreachable' when it cannot answer (no registry, unreadable) or the database cannot be opened.
   */
  byPrefix(prefix: string): Project | null | 'unreachable' | { ambiguous: string[] } {
    const answer = resolvePrefix(prefix, this.#identity, this.ctx.federationDb);
    if (answer === null || answer === 'unreachable' || 'ambiguous' in answer) return answer;
    if ('home' in answer) return this.home;
    return this.byId(answer.id) ?? 'unreachable';
  }
  /** A stored link's project, by its ID: this project, or a registered one opened once per call; null when unreadable. */
  byId(id: string): Project | null {
    const key = id.toLowerCase();
    if (this.#byId.has(key)) return this.#byId.get(key) ?? null;
    let project: Project | null = null;
    try {
      const row = this.ctx.federationDb?.query<{ id: string; name: string; path: string; db_relative: string }, [string]>(
        'SELECT id, name, path, db_relative FROM projects WHERE active = 1 AND lower(id) = lower(?)').get(id);
      if (row) project = this.open({ ...row, home: false, given: row.id, result_id: row.id, root: row.path });
    } catch { project = null; }
    this.#byId.set(key, project);
    return project;
  }
  /** A project of a search scope: the home, or a lease; null when its database cannot be opened. */
  open(scoped: SearchProject): Project | null {
    if (scoped.home) return this.home;
    const key = scoped.id.toLowerCase();
    if (this.#byId.has(key)) return this.#byId.get(key) ?? null;
    let project: Project | null = null;
    try {
      const lease = openSearchProject(scoped, this.ctx.federationDb ?? undefined);
      if (lease) {
        this.#leases.push(lease.db);
        project = projectOf(lease.db, scoped.id, scoped.name, scoped.path ?? null, this.names);
      }
    } catch { project = null; }
    this.#byId.set(key, project);
    return project;
  }
  close(): void { for (const db of this.#leases.splice(0)) { try { db.close(); } catch { /* best effort */ } } }
}

function hasLinksColumn(db: Database): boolean {
  try {
    return db.query<{ n: number }, []>("SELECT count(*) AS n FROM pragma_table_xinfo('state_entries') WHERE name = 'links'").get()!.n === 1;
  } catch { return false; }
}

const TYPE_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');
/**
 * The two linking-entry statements of a reverse lookup: by entry (the keys are `<project form, lower case>:<n>`) and
 * by file path. As with `LINKED_FROM_SQL`, the unary `+` on `type` lets the planner read the partial index of linked
 * current entries instead of every current entry.
 */
export const LINKING_ENTRY_SQL = `
      SELECT se.id, se.entry_id, se.content, se.invalid_at, se.links, j.value AS link
      FROM state_entries se, json_each(se.links) j
      WHERE se.links IS NOT NULL AND se.invalid_at IS NULL AND +se.type IN (${TYPE_LIST})
        AND json_extract(j.value, '$.kind') = 'entry'
        AND (lower(json_extract(j.value, '$.project')) || ':' || json_extract(j.value, '$.n')) IN (SELECT value FROM json_each(?))
      ORDER BY se.id, j.key`;
export const LINKING_FILE_SQL = `
      SELECT se.id, se.entry_id, se.content, se.invalid_at, se.links, j.value AS link
      FROM state_entries se, json_each(se.links) j
      WHERE se.links IS NOT NULL AND se.invalid_at IS NULL AND +se.type IN (${TYPE_LIST})
        AND json_extract(j.value, '$.kind') = 'file' AND json_extract(j.value, '$.path') = ?
      ORDER BY se.id, j.key`;
const numberOf = (entryId: string) => Number(entryId.slice(entryId.lastIndexOf(':') + 1));
const display = (project: Project, entryId: string) => `${project.prefix}:${numberOf(entryId)}`;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
/** Project name, then (for two projects of one name) project ID, then entry number. */
const byProjectThenNumber = (a: { project: Project; row: { entry_id: string } }, b: { project: Project; row: { entry_id: string } }) =>
  compare(a.project.name, b.project.name) || compare(a.project.id.toLowerCase(), b.project.id.toLowerCase())
  || numberOf(a.row.entry_id) - numberOf(b.row.entry_id);

/** A stored value read for display: null when it cannot be read (only edits outside SAMS make one). */
function readLinks(value: string | null): StoredLink[] | null {
  if (value === null) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'object' || item === null || typeof item.rel !== 'string' || typeof item.kind !== 'string')) return null;
    return parsed as StoredLink[];
  } catch { return null; }
}

// ─── One call ──────────────────────────────────────────────────────────────────────────────────────────────────

let testDefaults: Partial<Pick<LinksContext, 'fs' | 'now' | 'limits' | 'windows'>> = {};
/** Tests only: the facade, clock, limits and path rules a handler's call uses; no argument restores the defaults. */
export function setLinksDefaultsForTests(next: Partial<Pick<LinksContext, 'fs' | 'now' | 'limits' | 'windows'>> = {}): void {
  testDefaults = next;
}

/** Answers one `sams_links` call. Throws ValidationError for a refusal of §3.6. */
export async function followLinks(given: LinksContext, input: LinksQuery): Promise<LinksOutcome> {
  const ctx: LinksContext = { ...testDefaults, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) } as LinksContext;
  const operation = validate(input);
  const projects = new Projects(ctx);
  try {
    const call = new Call(ctx, projects, ctx.limits ?? LINKS_LIMITS, ctx.now ?? (() => performance.now()), input);
    if (operation === 'forward') return await call.forward(input.entry_id!.trim());
    if (operation === 'reverse') return await call.reverse(input.target!.trim());
    return await call.gaps(input.gaps!);
  } finally {
    projects.close();
  }
}

interface EntryRow { id: number; entry_id: string; content: string; invalid_at: string | null; links: string | null }
interface LevelEntry { project: Project; row: EntryRow }
/** One linking row a reverse statement found: the linking entry, its link, and the entry of the level before it names. */
interface Found { project: Project; row: EntryRow; link: StoredLink; names: LevelEntry; earlierOf?: string }

class Call {
  readonly budget: SharedFileBudget;
  readonly notChecked = new Map<string, number>();
  readonly unreachable = new Set<string>();
  readonly linksUnavailable = new Set<string>();
  readonly searched = new Set<string>();
  readonly sessions = new Map<string, FileCheckSession>();
  readonly markers = new Map<string, string>();
  /** Gaps with `problems`: outcomes §3.4 excludes from problems, counted so an empty listing says what it holds (F2). */
  readonly inconclusive = new Map<string, number>();
  readonly fs: LocatorFs;
  cutByTime = false;
  datesReported = false;
  historyCut = 0;
  unreadable = 0;

  constructor(readonly ctx: LinksContext, readonly projects: Projects, readonly limits: LinksLimits,
    readonly now: () => number, readonly input: LinksQuery) {
    this.budget = { started: now(), filesRead: 0 };
    let real: LocatorFs | undefined = ctx.fs;
    this.fs = {
      lstat: async path => (real ??= await nodeLocatorFs()).lstat(path),
      realpath: async path => (real ??= await nodeLocatorFs()).realpath(path),
      read: async (path, max) => (real ??= await nodeLocatorFs()).read(path, max),
    };
  }

  /** The call's time budget is spent; record that time cut the call (§3.4). */
  timeSpent(): boolean {
    const spent = this.now() - this.budget.started >= this.limits.files.timeBudgetMs;
    if (spent) this.cutByTime = true;
    return spent;
  }

  count(reason: string): void { this.notChecked.set(reason, (this.notChecked.get(reason) ?? 0) + 1); }

  /**
   * §3.4: outcomes that are not problems are "counted in coverage where they apply" (audit F2; ruling of 18:34). A gaps
   * listing with `problems` counts under `LINKS_COVERAGE_INCONCLUSIVE`, by outcome word, each link whose check found:
   * its file `too_large`; its quote `present_more_than_once` (in a file or in an entry); its file read with
   * `lossy_decode` (a link both repeated and lossy counts under both); a citation, `not_checkable`. A project that could
   * not be read is named under `unreachable` (observeEntryLink); `not_checked` reasons are counted under `not_checked`.
   * Clean outcomes are not counted.
   */
  countInconclusive(observed: LinkObservation): void {
    const words: string[] = [];
    if ('file' in observed) {
      if (observed.file === 'too_large' || observed.file === 'present_more_than_once') words.push(observed.file);
      if ('lossy_decode' in observed && observed.lossy_decode) words.push('lossy_decode');
    } else if ('entry' in observed && 'quote' in observed && observed.quote === 'present_more_than_once') {
      words.push('present_more_than_once');
    } else if ('citation' in observed) {
      words.push('not_checkable');
    }
    for (const word of words) this.inconclusive.set(word, (this.inconclusive.get(word) ?? 0) + 1);
  }

  /** A file link checked against its entry's project folder, under the call's one file cap and clock. */
  async checkFile(project: Project, link: StoredLink): Promise<LinkObservation> {
    if (this.timeSpent()) { this.count('time'); return { not_checked: 'time' }; }
    if (project.root === null) { this.count('fault'); return { not_checked: 'fault' }; }
    let session = this.sessions.get(project.root);
    if (!session) {
      // Design audit SAMS-03: the home's excluded folders inside this project's folder; unplaceable, the link is a fault.
      let rootExclusions: string[];
      try { rootExclusions = rootExclusionsFrom(this.ctx.db, project.root); }
      catch { this.count('fault'); return { not_checked: 'fault' }; }
      session = fileCheckSession(project.root, this.fs, this.now, this.limits.files, { shared: this.budget,
        ...(this.ctx.windows !== undefined ? { windows: this.ctx.windows } : {}), ...(rootExclusions.length ? { rootExclusions } : {}) });
      this.sessions.set(project.root, session);
    }
    try {
      const observed = await session.check({ path: link.path!, ...(link.quote !== undefined ? { quote: link.quote } : {}) });
      if ('not_checked' in observed) {
        this.count(observed.not_checked);
        if (observed.not_checked === 'time') this.cutByTime = true;
      }
      return observed;
    } catch {
      this.count('fault');
      return { not_checked: 'fault' };
    }
  }

  /** An entry link's observation, read in the project its stored ID names; a project that cannot be read is named. */
  observeEntryLink(link: StoredLink): LinkObservation {
    if (this.timeSpent()) { this.count('time'); return { not_checked: 'time' }; }
    const project = this.projects.byId(String(link.project));
    if (!project) { this.unreachable.add(this.unreachableLabel(link)); return { entry: 'project_unreachable' }; }
    try {
      const observed = observeEntry(project, link, () => this.timeSpent());
      if ('not_checked' in observed) this.count(observed.not_checked);
      if ('last_changed' in observed) this.datesReported = true;
      return observed;
    } catch {
      this.count('fault');
      return { not_checked: 'fault' };
    }
  }

  /** An entry's content marker, computed once per entry in a call (§3.4: one hash per displayed entry; audit F7). */
  marker(project: Project, row: { id: number; content: string | null }): string | null {
    if (row.content === null) return null;
    const key = entryKey(project, row.id);
    let marker = this.markers.get(key);
    if (marker === undefined) { marker = contentMarker(row.content); this.markers.set(key, marker); }
    return marker;
  }

  /**
   * A link's target as the row prints it: a file or citation as written; an entry address from the stored project ID
   * and number (`ProjectNames`), never from the written spelling, which a rename can leave naming another project.
   */
  targetShown(link: StoredLink): string {
    if (link.kind !== 'entry') return linkTargetAsWritten(link);
    return `${this.projects.names.prefix(String(link.project))}:${link.n}`;
  }

  /** A project named by a link that could not be read, labelled as coverage lists label it (by its stored ID). */
  unreachableLabel(link: StoredLink): string {
    return this.projects.names.label(String(link.project));
  }

  /** One link's row fields, as written; `carried` when its marker is not the current text's `marker`. */
  linkFields(link: StoredLink, marker: string | null): Omit<LinksRow, 'level' | 'from' | 'gap'> {
    return {
      rel: link.rel, kind: link.kind, target: this.targetShown(link),
      ...(link.at !== undefined ? { at: link.at } : {}), ...(link.quote !== undefined ? { quote: link.quote } : {}),
      ...(link.checked !== undefined ? { checked: link.checked } : {}), ...(link.note !== undefined ? { note: link.note } : {}),
      recorded: link.recorded, ...(marker !== null && link.given_for !== marker ? { carried: true as const } : {}),
    };
  }

  links(entry: LevelEntry): StoredLink[] {
    const links = readLinks(entry.row.links);
    if (links === null) { this.unreadable++; return []; }
    return links;
  }

  coverage(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const notChecked = Object.fromEntries([...this.notChecked].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    return {
      projects_searched: [...this.searched], unreachable: [...this.unreachable], links_unavailable: [...this.linksUnavailable],
      not_checked: notChecked, history_cut_short: this.historyCut,
      ...(this.unreadable ? { links_unreadable: this.unreadable } : {}),
      ...(this.datesReported ? { dates_note: LINK_DATES_NOTE } : {}), ...extra,
    };
  }

  /** The entry an address names, in the project it names; refused when there is none or it cannot be read. */
  resolveAddress(address: string, field: 'entry_id' | 'target'): LevelEntry {
    if (!ENTRY_ADDRESS.test(address)) throw new ValidationError(LINKS_TOOL_MESSAGES.noEntry(address), field);
    const at = address.lastIndexOf(':');
    const project = this.projects.byPrefix(address.slice(0, at));
    if (project === 'unreachable') throw new ValidationError(LINKS_TOOL_MESSAGES.unreachable(address), field);
    if (project && 'ambiguous' in project) {
      throw new ValidationError(LINKS_TOOL_MESSAGES.ambiguousName(address, address.slice(0, at), project.ambiguous, address.slice(at + 1)), field);
    }
    if (!project) throw new ValidationError(LINKS_TOOL_MESSAGES.noEntry(address), field);
    const number = String(Number(address.slice(at + 1)));
    const found = resolveOwnNumbers(project.db, project.forms, [number]).get(number);
    if (!found) throw new ValidationError(LINKS_TOOL_MESSAGES.noEntry(address), field);
    return { project, row: this.readRow(project, found.id) };
  }

  readRow(project: Project, id: number): EntryRow {
    return project.db.query<EntryRow, [number]>(
      `SELECT id, entry_id, content, invalid_at, ${project.hasLinks ? 'links' : 'NULL AS links'} FROM state_entries WHERE id = ?`).get(id)!;
  }

  /** The header's subject: current, or replaced with how and by what (as `target_now` shows it). */
  subject(entry: LevelEntry): Record<string, unknown> {
    const shown = display(entry.project, entry.row.entry_id);
    if (entry.row.invalid_at === null) return { entry_id: shown, status: 'current' };
    const route = findReplacements(entry.project.db, [entry.row.id]).get(entry.row.id);
    return {
      entry_id: shown, status: 'replaced', via: route?.immediate?.via ?? null,
      successor: route?.immediate ? display(entry.project, route.immediate.entry_id) : null,
      current_successor: route?.current ? display(entry.project, route.current) : null,
    };
  }

  /** §3.4 Breadth: at most `breadth` entries at a deeper level, by project name then entry number, the cut stated. */
  keep<T extends { entry: LevelEntry; from: LevelEntry[] }>(level: number, next: T[], truncated: LinksTruncation[]): T[] {
    const ordered = [...next].sort((a, b) => byProjectThenNumber(a.entry, b.entry));
    const left = ordered.slice(this.limits.breadth);
    if (left.length) {
      const from = new Set<string>();
      for (const item of left) for (const parent of item.from) from.add(display(parent.project, parent.row.entry_id));
      truncated.push({ level, left_out: left.length, from: [...from] });
    }
    return ordered.slice(0, this.limits.breadth);
  }

  // ─── Forward ────────────────────────────────────────────────────────────────────────────────────────────────

  async forward(address: string): Promise<LinksOutcome> {
    const start = this.resolveAddress(address, 'entry_id');
    const depth = this.input.depth ?? 1;
    const rows: LinksRow[] = [];
    const levels: LinksLevel[] = [];
    const truncated: LinksTruncation[] = [];
    const seen = new Set<string>([entryKey(start.project, start.row.id)]);
    let level: LevelEntry[] = [start];
    for (let n = 1; n <= depth && level.length; n++) {
      if (n > 1 && this.timeSpent()) { truncated.push({ level: n, by: 'time' }); break; }
      const next = new Map<string, { entry: LevelEntry; from: LevelEntry[] }>();
      let linkCount = 0;
      for (const entry of level) {
        this.searched.add(entry.project.label);
        if (!entry.project.hasLinks) { this.linksUnavailable.add(entry.project.label); continue; }
        for (const link of this.links(entry)) {
          linkCount++;
          const observed = link.kind === 'entry' ? this.observeEntryLink(link)
            : link.kind === 'citation' ? { citation: 'not_checkable' as const }
            : this.input.check_files ? await this.checkFile(entry.project, link)
            : (this.count('not_requested'), { not_checked: 'not_requested' as const });
          rows.push({ level: n, from: display(entry.project, entry.row.entry_id), ...this.linkFields(link, this.marker(entry.project, entry.row)), observed });
          if (n === depth || link.kind !== 'entry' || link.rel !== 'relies_on') continue;
          const target = this.projects.byId(String(link.project));
          if (!target) { this.unreachable.add(this.unreachableLabel(link)); continue; }
          const found = resolveOwnNumbers(target.db, target.forms, [String(link.n)]).get(String(link.n));
          if (!found) continue;
          const key = entryKey(target, found.id);
          const already = next.get(key);
          if (already) { if (!already.from.includes(entry)) already.from.push(entry); continue; }
          if (seen.has(key)) continue;
          // A replaced entry met on the chain: the version that was cited is read and its links followed (§3.4).
          next.set(key, { entry: { project: target, row: this.readRow(target, found.id) }, from: [entry] });
        }
      }
      levels.push({ level: n, entries: level.length, links: linkCount });
      for (const key of next.keys()) seen.add(key);
      level = this.keep(n + 1, [...next.values()], truncated).map(item => item.entry);
    }
    const ignored = this.ignoredSelection();
    const result: LinksResult = {
      operation: 'forward', entry: this.subject(start), coverage: this.coverage(), levels,
      ...(truncated.length ? { truncated } : {}), ...(ignored ? { ignored } : {}), first_page_only: true, rows,
    };
    return { result, cutByTime: this.cutByTime };
  }

  /** §3.4: project selection given with `entry_id` is ignored, each argument echoed as given. */
  ignoredSelection(): Record<string, unknown> | undefined {
    const given = Object.fromEntries((['project_ids', 'project_group', 'cross_project'] as const)
      .filter(key => this.input[key] !== undefined).map(key => [key, this.input[key]]));
    return Object.keys(given).length ? given : undefined;
  }

  // ─── Reverse ────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The projects a reverse lookup or gaps reads: `sams_search`'s selection; those that cannot be read named. `selected`
   * is every project the selection named, in order, whether or not it could be read: keyed by project ID (a name that
   * resolved to no project by the name as given), labelled by name (audit F3, F4: the count of projects is by ID).
   */
  scopeProjects(): { open: Project[]; selected: Array<{ key: string; label: string }> } {
    const forms = this.projects.home.forms;
    const scope = resolveSearchScope(this.ctx.db, this.input,
      { project_id: forms.name || 'local', ...(forms.uuid ? { project_uuid: forms.uuid } : {}), ...(this.ctx.projectPath ? { root: this.ctx.projectPath } : {}) },
      this.ctx.federationDb);
    const open: Project[] = [];
    const selected: Array<{ key: string; label: string }> = [];
    for (const scoped of scope.projects) {
      const project = this.projects.open(scoped);
      const label = project?.label ?? this.projects.names.label(scoped.id, scoped.name);
      selected.push({ key: scoped.id.toLowerCase(), label });
      if (project) open.push(project); else this.unreachable.add(label);
    }
    for (const missing of scope.not_searched) {
      const label = missing.project_id ? this.projects.names.label(missing.project_id, missing.project ?? null) : String(missing.project ?? missing.given);
      selected.push({ key: missing.project_id ? missing.project_id.toLowerCase() : `given:${missing.given}`, label });
      this.unreachable.add(label);
    }
    return { open, selected };
  }

  async reverse(target: string): Promise<LinksOutcome> {
    const isEntry = ENTRY_ADDRESS.test(target);
    const path = isEntry ? null : normaliseFilePath(target);
    if (!isEntry && path === null) throw new ValidationError(LINKS_TOOL_MESSAGES.notATarget, 'target');
    const start = isEntry ? this.resolveAddress(target, 'target') : null;
    const { open, selected } = this.scopeProjects();
    if (path !== null && new Set(selected.map(project => project.key)).size > 1) throw new ValidationError(LINKS_TOOL_MESSAGES.pathAcrossProjects, 'target');

    const depth = this.input.depth ?? 1;
    const rows: LinksRow[] = [];
    const levels: LinksLevel[] = [];
    const truncated: LinksTruncation[] = [];
    let leftByQuote = 0;
    const seen = new Set<string>(start ? [entryKey(start.project, start.row.id)] : []);
    const earlier = start ? this.earlierVersions(start) : new Map<number, string>();
    let named: LevelEntry[] = start ? [start] : [];
    for (let n = 1; n <= depth; n++) {
      if (n > 1 && !named.length) break;
      if (n > 1 && this.timeSpent()) { truncated.push({ level: n, by: 'time' }); break; }
      // Every linking row of this level, from every project read; level 1 names the target, deeper levels the entries
      // of the level before that rely on what they name.
      const found: Found[] = [];
      for (const project of open) {
        this.searched.add(project.label);
        if (!project.hasLinks) { this.linksUnavailable.add(project.label); continue; }
        if (n === 1 && path !== null) found.push(...this.fileLinking(project, path));
        else found.push(...this.linking(project, named, n === 1 ? earlier : new Map()));
      }
      // The linking entries of this level, each listed once, at its first level (§3.4 Chains).
      const byEntry = new Map<string, { entry: LevelEntry; from: LevelEntry[]; rows: Found[] }>();
      for (const item of found) {
        const key = entryKey(item.project, item.row.id);
        if (seen.has(key)) continue;
        if (n === 1 && this.input.quote !== undefined && !quoteMatches(item.link.quote, this.input.quote)) { leftByQuote++; continue; }
        const group = byEntry.get(key) ?? { entry: { project: item.project, row: item.row }, from: [], rows: [] };
        if (!group.from.includes(item.names)) group.from.push(item.names);
        group.rows.push(item);
        byEntry.set(key, group);
      }
      for (const key of byEntry.keys()) seen.add(key);
      const kept = n === 1 ? [...byEntry.values()].sort((a, b) => byProjectThenNumber(a.entry, b.entry)) : this.keep(n, [...byEntry.values()], truncated);
      let linkCount = 0;
      for (const group of kept) {
        for (const item of group.rows) {
          linkCount++;
          const observed = item.link.kind !== 'file' ? undefined
            : this.input.check_files ? await this.checkFile(item.project, item.link)
            : (this.count('not_requested'), { not_checked: 'not_requested' as const });
          rows.push({
            level: n, from: display(item.project, item.row.entry_id), ...this.linkFields(item.link, this.marker(item.project, item.row)),
            ...(item.earlierOf ? { earlier_version_of: item.earlierOf } : {}), ...(observed ? { observed } : {}),
          });
        }
      }
      levels.push({ level: n, entries: kept.length, links: linkCount });
      if (n === depth) break;
      named = kept.filter(group => group.rows.some(item => item.link.rel === 'relies_on')).map(group => group.entry);
    }
    const result: LinksResult = {
      operation: 'reverse',
      // A file target is looked up in the one project the selection named, named here even when it could not be read.
      target: start ? this.subject(start) : { file: path, project: selected[0]?.label ?? null },
      coverage: this.coverage(this.input.quote !== undefined ? { left_out_by_quote: leftByQuote } : {}), levels,
      ...(truncated.length ? { truncated } : {}), first_page_only: true, rows,
    };
    return { result, cutByTime: this.cutByTime };
  }

  /**
   * The current entries of one project whose links name one of `named`, or (level 1) an earlier version of the target:
   * one statement, matching the stored project ID and number, so every spelling and a renamed project match.
   */
  linking(project: Project, named: LevelEntry[], earlier: Map<number, string>): Found[] {
    const owner = new Map<string, { names: LevelEntry; earlierOf?: string }>();
    for (const entry of named) {
      for (const key of entry.project.keys) {
        owner.set(`${key}:${numberOf(entry.row.entry_id)}`, { names: entry });
        for (const n of earlier.keys()) owner.set(`${key}:${n}`, { names: entry, earlierOf: display(entry.project, entry.row.entry_id) });
      }
    }
    if (!owner.size) return [];
    const rows = project.db.query<EntryRow & { link: string }, [string]>(LINKING_ENTRY_SQL).all(JSON.stringify([...owner.keys()]));
    return rows.map(row => {
      const link = JSON.parse(row.link) as StoredLink;
      const who = owner.get(`${String(link.project).toLowerCase()}:${link.n}`)!;
      return { project, row, link, names: who.names, ...(who.earlierOf ? { earlierOf: who.earlierOf } : {}) };
    });
  }

  /** The current entries of one project whose file links name `path` (normalised, as stored). */
  fileLinking(project: Project, path: string): Found[] {
    const rows = project.db.query<EntryRow & { link: string }, [string]>(LINKING_FILE_SQL).all(path);
    const file: LevelEntry = { project, row: { id: 0, entry_id: path, content: '', invalid_at: null, links: null } };
    return rows.map(row => ({ project, row, link: JSON.parse(row.link) as StoredLink, names: file }));
  }

  /**
   * The numbers of the versions an entry replaced, walked back at most 200: the inverse of the replacement rule
   * (core/replacement.ts): the entry it supersedes, and a lineage source its own `metadata.merge_sources` names. Other
   * lineage (a split's or a derivation's source, which stays current) is provenance, not an earlier version.
   */
  earlierVersions(entry: LevelEntry): Map<number, string> {
    const db = entry.project.db;
    const self = db.query<{ type: string; supersedes_id: number | null; metadata: string | null }, [number]>(
      'SELECT type, supersedes_id, metadata FROM state_entries WHERE id = ?');
    const byId = db.query<{ id: number; entry_id: string; type: string }, [number]>('SELECT id, entry_id, type FROM state_entries WHERE id = ?');
    const sources = db.query<{ id: number; entry_id: string; type: string }, [number]>(`
      SELECT se.id, se.entry_id, se.type FROM state_lineage sl JOIN state_entries se ON se.id = sl.source_state_entry_id
      WHERE sl.synthesized_state_entry_id = ? AND sl.source_state_entry_id IS NOT NULL ORDER BY se.id`);
    const out = new Map<number, string>();
    const queue = [entry.row.id];
    const visited = new Set<number>(queue);
    let cut = false;
    while (queue.length && !cut) {
      const id = queue.shift()!;
      const row = self.get(id);
      if (!row || !isActiveEntryType(row.type)) continue;
      const before: Array<{ id: number; entry_id: string; type: string }> = [];
      if (row.supersedes_id !== null) { const parent = byId.get(row.supersedes_id); if (parent) before.push(parent); }
      const witnessed = mergeSourcesOf(row.metadata);
      if (witnessed.size) for (const source of sources.all(id)) if (witnessed.has(source.entry_id)) before.push(source);
      before.sort((a, b) => a.id - b.id);
      for (const version of before) {
        if (visited.has(version.id)) continue;
        // A parent of an inactive type is not an earlier version: core/replacement.ts gives an inactive origin no
        // successor, so it is tested before it is admitted or counted, not only before it is expanded (re-read 2, R3).
        if (!isActiveEntryType(version.type)) { visited.add(version.id); continue; }
        // The bound applies to each version found, so one merge of many sources cannot pass it (F5).
        if (out.size >= LINK_HISTORY_ROWS) { cut = true; break; }
        visited.add(version.id);
        out.set(numberOf(version.entry_id), display(entry.project, version.entry_id));
        queue.push(version.id);
      }
    }
    if (cut) this.historyCut++;
    return out;
  }

  // ─── Gaps ───────────────────────────────────────────────────────────────────────────────────────────────────

  async gaps(scopeInput: NonNullable<LinksQuery['gaps']>): Promise<LinksOutcome> {
    const filter = entryFilterSql({
      ...(scopeInput.type !== undefined ? { type: scopeInput.type } : {}),
      ...(scopeInput.section !== undefined ? { section: scopeInput.section } : {}),
      ...(scopeInput.tags !== undefined ? { tags: scopeInput.tags } : {}),
    } as SearchInput);
    // Ruling of 18:34: the rows that name a link (conflicts_with, carried, problem) come first, for the whole call; the
    // census of entries recording no relies_on follows. Each run: projects in scope order, then entry number.
    const rows: LinksRow[] = [];
    const census: LinksRow[] = [];
    const byType: Record<string, number> = {};
    const leftOut = { record: 0, ruled_out: 0, status_superseded: 0 };
    let inScope = 0;
    for (const project of this.scopeProjects().open) {
      this.searched.add(project.label);
      if (!project.hasLinks) { this.linksUnavailable.add(project.label); continue; }
      const entries = project.db.query<{ id: number; entry_id: string; type: string; links: string | null; invalid_at: string | null;
        injection_priority: string; epistemic_status: string; content: string | null }, (string | number)[]>(`
        SELECT se.id, se.entry_id, se.type, se.links, se.invalid_at, se.injection_priority, se.epistemic_status,
               CASE WHEN se.links IS NOT NULL THEN se.content END AS content
        FROM state_entries se WHERE ${filter.predicates} ORDER BY se.id`).all(...filter.params);
      const ordered = [...entries].sort((a, b) => numberOf(a.entry_id) - numberOf(b.entry_id));
      for (const entry of ordered) {
        if (!isCurrentStartRow(entry as Parameters<typeof isCurrentStartRow>[0])) {
          if (entry.injection_priority === 'ARCHIVE') leftOut.record++;
          else if (entry.epistemic_status === 'eliminated') leftOut.ruled_out++;
          else leftOut.status_superseded++;
          continue;
        }
        inScope++;
        byType[entry.type] = (byType[entry.type] ?? 0) + 1;
        const from = display(project, entry.entry_id);
        const links = this.links({ project, row: { id: entry.id, entry_id: entry.entry_id, content: entry.content ?? '', invalid_at: null, links: entry.links } });
        if (!links.some(link => link.rel === 'relies_on')) census.push({ from, gap: 'no relies_on' });
        const marker = links.length ? this.marker(project, entry) : null;
        const fields = links.map(link => this.linkFields(link, marker));
        links.forEach((link, i) => { if (link.rel === 'conflicts_with') rows.push({ from, gap: 'conflicts_with', ...fields[i] }); });
        links.forEach((_, i) => { if (fields[i].carried) rows.push({ from, gap: 'carried', ...fields[i] }); });
        if (!scopeInput.problems) continue;
        for (const [i, link] of links.entries()) {
          const observed = link.kind === 'entry' ? this.observeEntryLink(link)
            : link.kind === 'file' ? await this.checkFile(project, link)
            : { citation: 'not_checkable' as const };
          if (isProblem(link, observed)) rows.push({ from, gap: 'problem', ...fields[i], observed });
          else this.countInconclusive(observed);
        }
      }
    }
    rows.push(...census);
    const ignored = this.input.check_files !== undefined ? { check_files: this.input.check_files } : undefined;
    const result: LinksResult = {
      operation: 'gaps',
      scope: {
        ...(scopeInput.type !== undefined ? { type: scopeInput.type } : {}), ...(scopeInput.section !== undefined ? { section: scopeInput.section } : {}),
        ...(scopeInput.tags !== undefined ? { tags: scopeInput.tags } : {}), problems: scopeInput.problems === true,
      },
      coverage: this.coverage({
        entries_in_scope: inScope, by_type: byType, left_out: leftOut,
        ...(scopeInput.problems ? { [LINKS_COVERAGE_INCONCLUSIVE]: Object.fromEntries([...this.inconclusive].sort(([a], [b]) => compare(a, b))) } : {}),
      }),
      ...(ignored ? { ignored } : {}), first_page_only: true, rows,
    };
    return { result, cutByTime: this.cutByTime };
  }
}

/**
 * §3.4's problem list: quote `not_present`; `file_not_found`; entry `not_found`; entry `replaced`, unless the link's
 * `checked` is later than the replacement; a change of the target's status after `checked` to disputed, eliminated or
 * superseded; `refused`; `outside_project`; `not_text`. Nothing else is a problem.
 */
export function isProblem(link: StoredLink, observed: LinkObservation): boolean {
  if ('file' in observed) return ['not_present', 'file_not_found', 'refused', 'outside_project', 'not_text'].includes(observed.file);
  if (!('entry' in observed)) return false;
  if (observed.entry === 'not_found') return true;
  if (observed.entry === 'project_unreachable') return false;
  if ('quote' in observed && observed.quote === 'not_present') return true;
  if (observed.entry === 'replaced') return link.checked === undefined || (observed.after_check ?? []).includes('replaced');
  return 'status' in observed && observed.status !== undefined && (observed.after_check ?? []).includes('status_changed');
}

/** §3.4 `quote`: a link whose own quote contains the words or lies within them (after §3.2's fold), or that quotes nothing. */
export function quoteMatches(linkQuote: string | undefined, words: string): boolean {
  if (linkQuote === undefined) return true;
  const a = foldForQuote(linkQuote).trim();
  const b = foldForQuote(words).trim();
  return a.includes(b) || b.includes(a);
}

const entryKey = (project: Project, id: number) => `${project.id.toLowerCase()}\u0000${id}`;
/** The entry IDs a merged entry's system-owned witness names (core/replacement.ts reads the same field); empty if none. */
function mergeSourcesOf(metadata: string | null): Set<string> {
  try {
    const sources = JSON.parse(metadata ?? '{}')?.merge_sources;
    return new Set(Array.isArray(sources) ? sources.filter((s: unknown): s is string => typeof s === 'string') : []);
  } catch { return new Set(); }
}
