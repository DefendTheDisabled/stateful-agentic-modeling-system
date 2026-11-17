/**
 * CP-stm-128 C2: the links recorded on state entries — validation of both write arguments (`links`, the entry's whole
 * set; `links_change`, add and remove), resolution of entry addresses (held links first, then this project's own
 * forms, then the registry), identity (relation with the normalised target, `at` and `quote`), canonical storage, the
 * exact-text marker that derives "carried", and the application of a write to an entry's set (§3.1, §3.3).
 *
 * The rule this module exists to hold: a link an agent recorded is never lost or altered silently. A revision keeps
 * every link it was not told to drop and names every one it drops; a malformed or unresolvable link refuses the whole
 * write (a removal naming an address no registered project resolves is reported as not held instead: it can match
 * nothing); strings are stored exactly as given and compared after trimming and NFC only.
 *
 * Parsing (format rules and the registry lookup) runs before the write's transaction. Resolution against the links the
 * entry holds, the refusals that wait on it, and the application run inside the transaction, on the in-transaction
 * image, so nothing is computed from a copy read before it. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { ValidationError } from '../errors.js';
import { ownIdForms, ownProjectForms } from './citations.js';
import { normaliseFilePath } from '../files/scope.js';
import { eventTimeMs } from './entry-events.js';
import { journalHasLinks } from '../write/history.js';
import { ENTRY_TYPES } from '../types.js';
import { LINKED_FROM_SCOPE } from '../plugin/read-output-text.js';

export const LINK_RELATIONS = ['relies_on', 'conflicts_with'] as const;
export type LinkRelation = typeof LINK_RELATIONS[number];
export type LinkKind = 'entry' | 'file' | 'citation';

const TARGET_FIELDS = ['entry', 'file', 'citation'] as const;
const LINK_FIELDS = new Set<string>(['rel', ...TARGET_FIELDS, 'at', 'quote', 'checked', 'note']);
const REMOVE_FIELDS = new Set<string>([...TARGET_FIELDS, 'rel', 'at', 'quote']);
const CHANGE_FIELDS = new Set<string>(['add', 'remove']);

/** One stored link: canonical key order, absent fields omitted (§3.1 Storage). */
export interface StoredLink {
  rel: LinkRelation;
  kind: LinkKind;
  project?: string;
  n?: number;
  written?: string;
  path?: string;
  text?: string;
  at?: string;
  quote?: string;
  checked?: string;
  note?: string;
  /** UTC time the link first appeared on this entry or its predecessors. */
  recorded: string;
  /** SHA-256 hex of the entry's exact content when the link was last given; absent on a link a merge carried. */
  given_for?: string;
}

// ─── Model-visible refusal texts (CP-stm-128 §3.5 item 14; `checked` as amended Nov 16) ───────────────────────

/**
 * The `rel` sentences without an item prefix. A host that validates the tool's schema itself (v2) refuses a wrong or
 * missing `rel` before core sees it and prefixes the message with its own path, e.g. `- links[0].rel: `
 * (core/src/tool/runtime.ts formatInputIssues at the running Core); the schema's enum carries these texts so that the
 * agent is shown the same sentence on both hosts.
 */
export const RELATION_TEXTS = {
  unknown: (value: string) =>
    `\`rel\` must be \`relies_on\` or \`conflicts_with\`, not \`${value}\`. A relationship that needs its own reasoning is written as an entry that relies on both ends.`,
  missing: () =>
    'give `rel`: `relies_on` or `conflicts_with`. A relationship that needs its own reasoning is written as an entry that relies on both ends.',
} as const;

/** One home for every refusal text, so a wording change is one edit. `p` is the item's prefix, e.g. `links item 2`. */
export const LINK_MESSAGES = {
  unknownRelation: (p: string, value: string) => `${p}: ${RELATION_TEXTS.unknown(value)}`,
  noTarget: (p: string) => `${p}: give exactly one of entry, file or citation.`,
  manyTargets: (p: string, fields: string[]) =>
    `${p}: has ${fields.length === 2 ? `both ${fields[0]} and ${fields[1]}` : `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}`}; give exactly one. A source outside the project is a citation; a path inside it is a file.`,
  unknownField: (p: string, field: string) =>
    `${p}: unknown field \`${field}\`. A link has \`rel\`, one of \`entry\`, \`file\` or \`citation\`, and optionally \`at\`, \`quote\`, \`checked\`, \`note\`.`,
  emptyField: (p: string, field: string) => `${p}: \`${field}\` is empty. Leave a field out when there is nothing to put in it.`,
  unresolvable: (p: string, address: string) =>
    `${p}: '${address}' names no project SAMS can resolve. Use '<project>:<number>' with this project's name or the name of one registered project; a name two active projects share cannot be resolved.`,
  heldUnderTwo: (p: string, address: string, forms: string[]) =>
    `${p}: '${address}' is held by the entries being merged as links to two projects. Name the one you mean by its project ID: ${forms.map(form => `'${form}'`).join(' or ')}.`,
  registryUnreadable: (p: string, address: string) =>
    `${p}: '${address}' names another project, and the list of registered projects cannot be read now. Nothing was stored. Try again, or leave the link out and cite the entry in the text.`,
  self: (p: string) => `${p}: an entry cannot link to itself.`,
  replaced: (p: string, address: string) =>
    `${p}: '${address}' is an entry this one replaces; its successor already leads back to it, so mention it in the text if it matters.`,
  outsideProject: (p: string, path: string) =>
    `${p}: '${path}' is outside the project. A source outside the project is a citation, written as you would cite it.`,
  lineSuffix: (p: string, file: string, at: string) => `${p}: put the place in \`at\`, not on the path: file '${file}', at '${at}'.`,
  checked: (p: string) =>
    `${p}: \`checked\` must be a time with its UTC offset or Z, such as '2026-11-11T09:30-06:00': when the source was verified to say this, not when you wrote the link. If the verification gave no time or no offset, do not supply one; leave \`checked\` out and put what it gave, and whose it was, in \`note\`.`,
  sameLink: (arg: string, first: number, second: number) =>
    `${arg} items ${first} and ${second} are the same link: same relation, target, place and quote. Give it once.`,
  malformedRemove: (p: string) =>
    `${p}: name the target with exactly one of entry, file or citation. \`rel\`, \`at\` and \`quote\` may narrow it; no other field is read.`,
  bothPaths: () =>
    'Give `links` or `links_change`, not both. `links` states the entry\'s whole set; `links_change` adds or removes without saying anything about the others.',
  // Builder's texts for shapes §3.5 leaves unnamed (reported to the proposal owner; not from the texts file).
  notList: (arg: string) => `\`${arg}\` must be a list.`,
  notObject: (p: string) => `${p}: a link is an object with \`rel\` and one of \`entry\`, \`file\` or \`citation\`.`,
  notText: (p: string, field: string) => `${p}: \`${field}\` must be text.`,
  missingRelation: (p: string) => `${p}: ${RELATION_TEXTS.missing()}`,
  changeShape: () => '`links_change` is an object with `add`, a list of links to add, and `remove`, a list of links to drop.',
  changeUnknownField: (field: string) => `\`links_change\`: unknown field \`${field}\`. It has \`add\` and \`remove\`.`,
  noChangeOnCreate: () => '`links_change` changes the links an entry holds; a new entry holds none. Give `links`.',
} as const;

// ─── Parsed requests ──────────────────────────────────────────────────────────────────────────────────────────

/** What the registry said about an address's project name, read before the transaction and never refusing yet. */
export type RegistryAnswer = { status: 'resolved'; id: string } | { status: 'unresolved' }
  /** `ids`: the matching projects' IDs, in order, for a refusal that names them (sams_links; session 5, ISC 19482). */
  | { status: 'ambiguous'; ids: string[] } | { status: 'unreadable' };

interface EntryTarget { kind: 'entry'; written: string; prefix: string; n: number; own: string | null; registry: RegistryAnswer | null }
interface FileTarget { kind: 'file'; written: string; path: string }
interface CitationTarget { kind: 'citation'; text: string }
type ParsedTarget = EntryTarget | FileTarget | CitationTarget;

interface ParsedLink {
  label: string; arg: string; pos: number; rel: LinkRelation; target: ParsedTarget;
  at?: string; quote?: string; checked?: string; note?: string;
}
interface ParsedRemove { label: string; arg: string; pos: number; target: ParsedTarget; rel?: LinkRelation; at?: string; quote?: string }

export type LinkRequest =
  | { mode: 'none' }
  | { mode: 'set'; items: ParsedLink[] }
  | { mode: 'change'; add: ParsedLink[]; remove: ParsedRemove[] };

export interface LinkParseContext {
  /** The database the entry lives in (the write's target database). */
  db: Database;
  /** The registry of projects; null or unreadable makes every foreign name unreadable. */
  federationDb?: Database | null;
  /** sams_write takes `links` only. */
  allowChange: boolean;
}

const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_.-]*:[1-9][0-9]*$/;
/** §3.1: a line suffix on a `file`, checked before normaliseFilePath. */
const LINE_SUFFIX = /(?::\d+(?:\s*[-–—]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-–—]\s*\d+)?)*(?::\d+)?|#L\d+(?:-L?\d+)?)$/u;
/** Brief item 5 (Nov 16): a full time with its UTC offset or Z; a bare time or a date alone is refused. */
const TIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const fold = (value: string) => value.trim().normalize('NFC');
const has = (item: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The registry lookup of §3.1 step 2: every active project whose name or ID equals the prefix, ignoring ASCII case. */
export function lookupRegistry(federationDb: Database | null | undefined, prefix: string): RegistryAnswer {
  if (!federationDb) return { status: 'unreadable' };
  try {
    const rows = federationDb.query<{ id: string }, [string, string]>(
      'SELECT DISTINCT id FROM projects WHERE active = 1 AND (lower(id) = lower(?) OR lower(name) = lower(?))',
    ).all(prefix, prefix);
    if (rows.length === 1) return { status: 'resolved', id: rows[0].id };
    return rows.length === 0 ? { status: 'unresolved' }
      : { status: 'ambiguous', ids: rows.map(row => row.id).sort((a, b) => a < b ? -1 : a > b ? 1 : 0) };
  } catch {
    return { status: 'unreadable' };
  }
}

function stringField(item: Record<string, unknown>, label: string, field: string): string | undefined {
  if (!has(item, field)) return undefined;
  const value = item[field];
  if (typeof value !== 'string') throw new ValidationError(LINK_MESSAGES.notText(label, field), argOf(label));
  if (value.trim() === '') throw new ValidationError(LINK_MESSAGES.emptyField(label, field), argOf(label));
  return value;
}
const argOf = (label: string) => label.startsWith('links_change') ? 'links_change' : 'links';

function parseRelation(item: Record<string, unknown>, label: string, required: boolean): LinkRelation | undefined {
  if (!has(item, 'rel')) {
    if (required) throw new ValidationError(LINK_MESSAGES.missingRelation(label), argOf(label));
    return undefined;
  }
  const value = item.rel;
  if (typeof value !== 'string' || !(LINK_RELATIONS as readonly string[]).includes(value)) {
    throw new ValidationError(LINK_MESSAGES.unknownRelation(label, typeof value === 'string' ? value : JSON.stringify(value)), argOf(label));
  }
  return value as LinkRelation;
}

function parseTarget(item: Record<string, unknown>, label: string, remove: boolean, context: LinkParseContext,
  forms: ReturnType<typeof ownProjectForms>): ParsedTarget {
  const present = TARGET_FIELDS.filter(field => has(item, field));
  if (present.length !== 1) {
    if (remove) throw new ValidationError(LINK_MESSAGES.malformedRemove(label), 'links_change');
    throw new ValidationError(present.length === 0 ? LINK_MESSAGES.noTarget(label) : LINK_MESSAGES.manyTargets(label, present), argOf(label));
  }
  const field = present[0];
  const value = stringField(item, label, field)!;
  if (field === 'citation') return { kind: 'citation', text: value };
  if (field === 'file') {
    const trimmed = value.trim();
    const suffix = LINE_SUFFIX.exec(trimmed);
    if (suffix) {
      const place = suffix[0].replace(/^[:#]/, '');
      throw new ValidationError(LINK_MESSAGES.lineSuffix(label, trimmed.slice(0, suffix.index), place), argOf(label));
    }
    const path = normaliseFilePath(trimmed);
    if (path === null) throw new ValidationError(LINK_MESSAGES.outsideProject(label, value), argOf(label));
    return { kind: 'file', written: value, path };
  }
  const address = value.trim();
  if (!ADDRESS.test(address)) throw new ValidationError(LINK_MESSAGES.unresolvable(label, value), argOf(label));
  const colon = address.lastIndexOf(':');
  const prefix = address.slice(0, colon);
  const n = Number(address.slice(colon + 1));
  if (!Number.isSafeInteger(n)) throw new ValidationError(LINK_MESSAGES.unresolvable(label, value), argOf(label));
  const own = forms.prefixes.some(form => form.toLowerCase() === prefix.toLowerCase()) ? forms.canonical : null;
  return { kind: 'entry', written: value, prefix, n, own, registry: own ? null : lookupRegistry(context.federationDb, prefix) };
}

function parseLink(item: unknown, arg: string, pos: number, context: LinkParseContext, forms: ReturnType<typeof ownProjectForms>): ParsedLink {
  const label = `${arg} item ${pos}`;
  if (!isPlainObject(item)) throw new ValidationError(LINK_MESSAGES.notObject(label), argOf(label));
  for (const key of Object.keys(item)) {
    if (!LINK_FIELDS.has(key)) throw new ValidationError(LINK_MESSAGES.unknownField(label, key), argOf(label));
  }
  const rel = parseRelation(item, label, true)!;
  const target = parseTarget(item, label, false, context, forms);
  const at = stringField(item, label, 'at');
  const quote = stringField(item, label, 'quote');
  const checked = stringField(item, label, 'checked');
  if (checked !== undefined && (!TIME_WITH_OFFSET.test(checked.trim()) || eventTimeMs(checked.trim()) === null)) {
    throw new ValidationError(LINK_MESSAGES.checked(label), argOf(label));
  }
  const note = stringField(item, label, 'note');
  return { label, arg, pos, rel, target, ...(at !== undefined ? { at } : {}), ...(quote !== undefined ? { quote } : {}),
    ...(checked !== undefined ? { checked } : {}), ...(note !== undefined ? { note } : {}) };
}

function parseRemove(item: unknown, pos: number, context: LinkParseContext, forms: ReturnType<typeof ownProjectForms>): ParsedRemove {
  const label = `links_change.remove item ${pos}`;
  if (!isPlainObject(item)) throw new ValidationError(LINK_MESSAGES.malformedRemove(label), 'links_change');
  for (const key of Object.keys(item)) {
    if (!REMOVE_FIELDS.has(key)) throw new ValidationError(LINK_MESSAGES.malformedRemove(label), 'links_change');
  }
  const target = parseTarget(item, label, true, context, forms);
  const rel = parseRelation(item, label, false);
  const at = stringField(item, label, 'at');
  const quote = stringField(item, label, 'quote');
  return { label, arg: 'links_change.remove', pos, target, ...(rel !== undefined ? { rel } : {}),
    ...(at !== undefined ? { at } : {}), ...(quote !== undefined ? { quote } : {}) };
}

/**
 * Format rules and the registry lookup, before the write's transaction (§3.1 Validation). Refuses with a
 * ValidationError naming the argument and the item; reads no state_entries row.
 */
export function parseLinkRequest(input: { links?: unknown; links_change?: unknown }, context: LinkParseContext): LinkRequest {
  const links = input.links, change = input.links_change;
  if (links === undefined && change === undefined) return { mode: 'none' };
  if (links !== undefined && change !== undefined) throw new ValidationError(LINK_MESSAGES.bothPaths(), 'links');
  const forms = ownProjectForms(context.db);
  if (links !== undefined) {
    if (!Array.isArray(links)) throw new ValidationError(LINK_MESSAGES.notList('links'), 'links');
    return { mode: 'set', items: links.map((item, index) => parseLink(item, 'links', index + 1, context, forms)) };
  }
  if (!context.allowChange) throw new ValidationError(LINK_MESSAGES.noChangeOnCreate(), 'links_change');
  if (!isPlainObject(change)) throw new ValidationError(LINK_MESSAGES.changeShape(), 'links_change');
  for (const key of Object.keys(change)) {
    if (!CHANGE_FIELDS.has(key)) throw new ValidationError(LINK_MESSAGES.changeUnknownField(key), 'links_change');
  }
  const add = has(change, 'add') ? change.add : [];
  const remove = has(change, 'remove') ? change.remove : [];
  if (!Array.isArray(add)) throw new ValidationError(LINK_MESSAGES.notList('links_change.add'), 'links_change');
  if (!Array.isArray(remove)) throw new ValidationError(LINK_MESSAGES.notList('links_change.remove'), 'links_change');
  return {
    mode: 'change',
    add: add.map((item, index) => parseLink(item, 'links_change.add', index + 1, context, forms)),
    remove: remove.map((item, index) => parseRemove(item, index + 1, context, forms)),
  };
}

// ─── Identity and the stored form ─────────────────────────────────────────────────────────────────────────────

interface ResolvedTarget { kind: LinkKind; key: string; project?: string; n?: number; written?: string; path?: string; text?: string }

function storedTargetKey(link: Pick<StoredLink, 'kind' | 'project' | 'n' | 'path' | 'text'>): string {
  if (link.kind === 'entry') return `e:${String(link.project).toLowerCase()}:${link.n}`;
  if (link.kind === 'file') return `f:${link.path}`;
  return `c:${fold(link.text ?? '')}`;
}
/** D17: the relation with the normalised target, `at` and `quote`; strings after trimming and NFC (ruling F). */
function identityKey(rel: string, targetKey: string, at: string | undefined, quote: string | undefined): string {
  return JSON.stringify([rel, targetKey, at === undefined ? null : fold(at), quote === undefined ? null : fold(quote)]);
}
export function linkIdentity(link: StoredLink): string {
  return identityKey(link.rel, storedTargetKey(link), link.at, link.quote);
}
/** What a result shows as the target: as written for an entry or file, the text for a citation. */
export function linkTargetAsWritten(link: StoredLink): string {
  return link.kind === 'citation' ? link.text ?? '' : link.written ?? (link.kind === 'entry' ? `${link.project}:${link.n}` : link.path ?? '');
}

/** The carried marker: SHA-256 of the entry's exact content, not the normalised content_hash (§3.1). */
export function contentMarker(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** A stored link in canonical key order. */
function canonical(link: StoredLink): StoredLink {
  const out: Record<string, unknown> = { rel: link.rel, kind: link.kind };
  if (link.kind === 'entry') { out.project = link.project; out.n = link.n; if (link.written !== undefined) out.written = link.written; }
  else if (link.kind === 'file') { out.path = link.path; if (link.written !== undefined) out.written = link.written; }
  else out.text = link.text;
  for (const key of ['at', 'quote', 'checked', 'note', 'recorded', 'given_for'] as const) {
    if (link[key] !== undefined) out[key] = link[key];
  }
  return out as unknown as StoredLink;
}

export function serializeLinks(links: StoredLink[]): string | null {
  return links.length ? JSON.stringify(links.map(canonical)) : null;
}

/** A stored `links` value. Anything but a list of links refuses the write: a set that cannot be read is never replaced. */
export function parseStoredLinks(value: unknown, where: string): StoredLink[] {
  if (value === null || value === undefined) return [];
  let parsed: unknown;
  try { parsed = typeof value === 'string' ? JSON.parse(value) : value; } catch { parsed = undefined; }
  if (!Array.isArray(parsed) || parsed.some(item => !isPlainObject(item) || typeof item.rel !== 'string' || typeof item.kind !== 'string')) {
    throw new ValidationError(`the stored links of ${where} cannot be read; nothing was written`, 'links');
  }
  return parsed as StoredLink[];
}

// ─── Resolution inside the transaction ────────────────────────────────────────────────────────────────────────

export interface ResolveContext {
  /** The links held before this write: the entry's on update, the predecessor's on supersede, every source's on merge. */
  held: StoredLink[];
  /** This project's permanent ID, the `project` of its own entries. */
  ownProject: string;
  /** The entry being written, when it already has a number: itself on update, the successor or new entry once allocated. */
  selfNumbers: number[];
  /** Entries this write replaces: the predecessor on supersede, every source on merge. */
  replacedNumbers: number[];
}

interface ResolvedLink { label: string; arg: string; pos: number; rel: LinkRelation; target: ResolvedTarget; identity: string;
  at?: string; quote?: string; checked?: string; note?: string }
interface ResolvedRemove { label: string; target: ResolvedTarget; rel?: LinkRelation; at?: string; quote?: string; echo: NotHeldItem }

export type ResolvedRequest =
  | { mode: 'none' }
  | { mode: 'set'; items: ResolvedLink[] }
  | { mode: 'change'; add: ResolvedLink[]; remove: ResolvedRemove[] };

/** The key of a remove item whose address no project resolves: it equals no stored link's key, so it matches nothing. */
const NO_TARGET_KEY = '';

function resolveTarget(target: ParsedTarget, label: string, context: ResolveContext, remove = false): ResolvedTarget {
  if (target.kind === 'citation') return { kind: 'citation', text: target.text, key: `c:${fold(target.text)}` };
  if (target.kind === 'file') return { kind: 'file', written: target.written, path: target.path, key: `f:${target.path}` };
  // Step 1: held links first, whatever the registry now says (§3.1, v1.2 rulings §1).
  const address = target.written.trim().toLowerCase();
  const claims = context.held.filter(link => link.kind === 'entry' && (
    (link.written !== undefined && link.written.trim().toLowerCase() === address)
    || (String(link.project).toLowerCase() === target.prefix.toLowerCase() && link.n === target.n)));
  const projects = [...new Map(claims.map(link => [String(link.project).toLowerCase(), link])).values()];
  if (projects.length > 1) {
    throw new ValidationError(LINK_MESSAGES.heldUnderTwo(label, target.written, projects.map(link => `${link.project}:${link.n}`)), argOf(label));
  }
  if (projects.length === 1) {
    const held = projects[0];
    return { kind: 'entry', project: held.project, n: held.n, written: target.written, key: `e:${String(held.project).toLowerCase()}:${held.n}` };
  }
  // Step 2: this project's own forms, then the registry answer read before the transaction.
  let project: string;
  if (target.own) project = target.own;
  else if (target.registry?.status === 'resolved') project = target.registry.id;
  else if (target.registry?.status === 'unreadable') throw new ValidationError(LINK_MESSAGES.registryUnreadable(label, target.written), argOf(label));
  // Ruling 5 (2026-11-16): the registry was read and named no project, so no held link can be meant (step 1 found
  // none) and "not held" is true. A removal reports it; storing such an address (an add, a `links` list) is refused.
  else if (remove && target.registry?.status === 'unresolved') return { kind: 'entry', written: target.written, n: target.n, key: NO_TARGET_KEY };
  else throw new ValidationError(LINK_MESSAGES.unresolvable(label, target.written), argOf(label));
  return { kind: 'entry', project, n: target.n, written: target.written, key: `e:${project.toLowerCase()}:${target.n}` };
}

function resolveLinks(items: ParsedLink[], arg: string, context: ResolveContext): ResolvedLink[] {
  const own = context.ownProject.toLowerCase();
  const seen = new Map<string, number>();
  return items.map(item => {
    const target = resolveTarget(item.target, item.label, context);
    if (target.kind === 'entry' && String(target.project).toLowerCase() === own) {
      if (context.selfNumbers.includes(target.n!)) throw new ValidationError(LINK_MESSAGES.self(item.label), argOf(item.label));
      if (context.replacedNumbers.includes(target.n!)) throw new ValidationError(LINK_MESSAGES.replaced(item.label, target.written!), argOf(item.label));
    }
    const identity = identityKey(item.rel, target.key, item.at, item.quote);
    const first = seen.get(identity);
    if (first !== undefined) throw new ValidationError(LINK_MESSAGES.sameLink(arg, first, item.pos), argOf(item.label));
    seen.set(identity, item.pos);
    return { label: item.label, arg: item.arg, pos: item.pos, rel: item.rel, target, identity,
      ...(item.at !== undefined ? { at: item.at } : {}), ...(item.quote !== undefined ? { quote: item.quote } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}), ...(item.note !== undefined ? { note: item.note } : {}) };
  });
}

/** Step 1 and the refusals that wait on it: run inside the transaction on the in-transaction image (§3.1). */
export function resolveLinkRequest(request: LinkRequest, context: ResolveContext): ResolvedRequest {
  if (request.mode === 'none') return request;
  if (request.mode === 'set') return { mode: 'set', items: resolveLinks(request.items, 'links', context) };
  const remove = request.remove.map(item => {
    const target = resolveTarget(item.target, item.label, context, true);
    const echo: NotHeldItem = { target: parsedTargetAsWritten(item.target), kind: item.target.kind,
      ...(item.rel !== undefined ? { rel: item.rel } : {}), ...(item.at !== undefined ? { at: item.at } : {}),
      ...(item.quote !== undefined ? { quote: item.quote } : {}) };
    return { label: item.label, target, echo, ...(item.rel !== undefined ? { rel: item.rel } : {}),
      ...(item.at !== undefined ? { at: item.at } : {}), ...(item.quote !== undefined ? { quote: item.quote } : {}) };
  });
  return { mode: 'change', add: resolveLinks(request.add, 'links_change.add', context), remove };
}
const parsedTargetAsWritten = (target: ParsedTarget) => target.kind === 'citation' ? target.text : target.written;

// ─── Results (§3.3 Write results) ─────────────────────────────────────────────────────────────────────────────

export type RemovedWhy = 'left out of the list' | 'removed by links_change' | 'different subject' | 'points at a merged source';
/** §3.2's closed outcome list, as the tool handler adds it to `added` and `given` items (write/link-observations.ts). */
export type LinkObservationShape = Record<string, unknown>;
export interface LinkResultItem { rel: LinkRelation; target: string; kind: LinkKind; at?: string; quote?: string; observed?: LinkObservationShape }
export interface GivenItem { rel: LinkRelation; target: string; kind: LinkKind; recorded: string; observed?: LinkObservationShape }
/** One linking entry, one relation and the entry it names (v1.2 rulings §3). */
export interface LinkedFromRow { entry_id: string; rel: LinkRelation; names: string }
export type LinkedFromResult =
  | { count: number; entries: LinkedFromRow[]; scope: string }
  | { not_checked: 'fault' | 'time' };
export interface CarriedItem { rel: LinkRelation; target: string; kind: LinkKind; recorded: string; observed: { not_checked: 'carried' } }
export interface RemovedItem extends LinkResultItem { why: RemovedWhy }
export interface NotHeldItem { target: string; kind: LinkKind; rel?: LinkRelation; at?: string; quote?: string }
export interface NotStoredResult {
  entry_id: string;
  why: 'the text matched this stored entry' | 'a merge with this entry was suggested';
  links: Array<{ rel: LinkRelation; target: string; kind: LinkKind }>;
}
export interface LinksResult {
  added?: LinkResultItem[];
  given?: GivenItem[];
  carried?: CarriedItem[];
  removed?: RemovedItem[];
  not_held?: NotHeldItem[];
  not_stored?: NotStoredResult;
  linked_from?: LinkedFromResult;
  more?: Record<string, number>;
  /** Builder's placement (§3.2 "every result that reports dates says once"): present only when an observation reports `last_changed`. */
  dates_note?: string;
}

/** §3.3 Caps: at most this many items per list; `more` counts the rest. */
export const LINK_RESULT_LIST_CAP = 12;
/** §3.3 Caps: every echoed string other than an entry address, cut to this many bytes of JSON-escaped UTF-8. */
export const LINK_ECHO_BYTES = 120;

const escapedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
/** Cut at a character boundary so the JSON-escaped form, `…` included, is at most LINK_ECHO_BYTES bytes. */
export function cutEcho(value: string): string {
  if (escapedBytes(value) <= LINK_ECHO_BYTES) return value;
  const budget = LINK_ECHO_BYTES - escapedBytes('…');
  let out = '';
  let used = 0;
  for (const char of value) {
    const size = escapedBytes(char);
    if (used + size > budget) break;
    out += char; used += size;
  }
  return out + '…';
}
const echoTarget = (kind: LinkKind, target: string) => kind === 'entry' ? target : cutEcho(target);

function resultItem(link: StoredLink): LinkResultItem {
  return { rel: link.rel, target: echoTarget(link.kind, linkTargetAsWritten(link)), kind: link.kind,
    ...(link.at !== undefined ? { at: cutEcho(link.at) } : {}), ...(link.quote !== undefined ? { quote: cutEcho(link.quote) } : {}) };
}
function givenItem(link: StoredLink): GivenItem {
  return { rel: link.rel, target: echoTarget(link.kind, linkTargetAsWritten(link)), kind: link.kind, recorded: link.recorded };
}
function echoNotHeld(item: NotHeldItem): NotHeldItem {
  return { target: echoTarget(item.kind, item.target), kind: item.kind, ...(item.rel !== undefined ? { rel: item.rel } : {}),
    ...(item.at !== undefined ? { at: cutEcho(item.at) } : {}), ...(item.quote !== undefined ? { quote: cutEcho(item.quote) } : {}) };
}

/** Builds the result key: lists capped at twelve in the given (stored) order, `more` for the rest, empty lists omitted. */
export function buildLinksResult(lists: {
  added?: StoredLink[]; given?: StoredLink[]; carried?: StoredLink[]; removed?: Array<{ link: StoredLink; why: RemovedWhy }>;
  not_held?: NotHeldItem[]; not_stored?: NotStoredResult;
}): LinksResult | undefined {
  const out: LinksResult = {};
  const more: Record<string, number> = {};
  const capped = <T>(name: string, items: T[] | undefined): T[] | undefined => {
    if (!items?.length) return undefined;
    if (items.length > LINK_RESULT_LIST_CAP) more[name] = items.length - LINK_RESULT_LIST_CAP;
    return items.slice(0, LINK_RESULT_LIST_CAP);
  };
  const added = capped('added', lists.added);
  if (added) out.added = added.map(resultItem);
  const given = capped('given', lists.given);
  if (given) out.given = given.map(givenItem);
  const carried = capped('carried', lists.carried);
  if (carried) out.carried = carried.map(link => ({ rel: link.rel, target: echoTarget(link.kind, linkTargetAsWritten(link)), kind: link.kind,
    recorded: link.recorded, observed: { not_checked: 'carried' as const } }));
  const removed = capped('removed', lists.removed);
  if (removed) out.removed = removed.map(({ link, why }) => ({ ...resultItem(link), why }));
  const notHeld = capped('not_held', lists.not_held);
  if (notHeld) out.not_held = notHeld.map(echoNotHeld);
  if (lists.not_stored) {
    const links = lists.not_stored.links;
    if (links.length > LINK_RESULT_LIST_CAP) more.not_stored = links.length - LINK_RESULT_LIST_CAP;
    out.not_stored = { ...lists.not_stored, links: links.slice(0, LINK_RESULT_LIST_CAP)
      .map(link => ({ rel: link.rel, target: echoTarget(link.kind, link.target), kind: link.kind })) };
  }
  if (Object.keys(more).length) out.more = more;
  return Object.keys(out).length ? out : undefined;
}

/**
 * §3.3 Placement: the `links` key goes immediately before the first of embedding, duplicate_check,
 * semantic_unavailable, meaning_skipped and content_edits; otherwise last. Returns a new object; without links, the
 * result itself, untouched.
 */
export function placeLinksKey<T extends object>(result: T, links: LinksResult | undefined): T {
  if (!links) return result;
  const out: Record<string, unknown> = {};
  let placed = false;
  for (const [key, value] of Object.entries(result)) {
    if (!placed && PLACE_BEFORE.has(key)) { out.links = links; placed = true; }
    out[key] = value;
  }
  if (!placed) out.links = links;
  return out as T;
}
const PLACE_BEFORE = new Set(['embedding', 'duplicate_check', 'semantic_unavailable', 'meaning_skipped', 'content_edits']);

// ─── Applying a write to a set (§3.3 Revision) ────────────────────────────────────────────────────────────────

export interface LinkPlan {
  /** The set the entry stores after the write, in stored order. */
  links: StoredLink[];
  /** Its stored value: canonical JSON, or NULL for no links. */
  value: string | null;
  /** The result key, when there is something to report. */
  result: LinksResult | undefined;
  /** The links this write gave (added and given), in stored order: what its tool handler observes (§3.2, D18). */
  observe: { ordered: StoredLink[]; added: StoredLink[]; given: StoredLink[] };
  /** Whether an identity was added or removed (a changed relation is both): a `linked_from` trigger (§3.3). */
  identitiesChanged: boolean;
}

export interface PlanInput {
  request: ResolvedRequest;
  /** The links that carry when nothing is given: the entry's own, the predecessor's, or the merge union. */
  base: StoredLink[];
  /** Links that do not carry, with why: a different subject, or a link to a merged source. Listed in `removed`. */
  dropped: Array<{ link: StoredLink; why: RemovedWhy }>;
  /** SHA-256 of the entry's exact content after the write. */
  marker: string;
  /** This write's UTC time, the `recorded` of every link it adds. */
  now: string;
  /** Whether a write with no links argument reports the carried set (text-changing update, supersede, merge). */
  reportCarried: boolean;
}

/**
 * The plan of a write that gives no link argument to an entry holding no links (most writes): nothing to store or
 * report, reached without the project lookup or the content hash a plan costs (dispositions of 2026-11-16, item 5).
 */
export function noLinksPlan(): LinkPlan {
  return { links: [], value: null, result: undefined, observe: { ordered: [], added: [], given: [] }, identitiesChanged: false };
}

function fromResolved(item: ResolvedLink, recorded: string, marker: string): StoredLink {
  const t = item.target;
  return canonical({ rel: item.rel, kind: t.kind,
    ...(t.kind === 'entry' ? { project: t.project, n: t.n, written: t.written } : {}),
    ...(t.kind === 'file' ? { path: t.path, written: t.written } : {}),
    ...(t.kind === 'citation' ? { text: t.text } : {}),
    ...(item.at !== undefined ? { at: item.at } : {}), ...(item.quote !== undefined ? { quote: item.quote } : {}),
    ...(item.checked !== undefined ? { checked: item.checked } : {}), ...(item.note !== undefined ? { note: item.note } : {}),
    recorded, given_for: marker });
}

function removeMatches(item: ResolvedRemove, link: StoredLink): boolean {
  if (storedTargetKey(link) !== item.target.key) return false;
  if (item.rel !== undefined && link.rel !== item.rel) return false;
  if (item.at !== undefined && (link.at === undefined || fold(link.at) !== fold(item.at))) return false;
  if (item.quote !== undefined && (link.quote === undefined || fold(link.quote) !== fold(item.quote))) return false;
  return true;
}

/** The set after the write and what the result reports, all from the in-transaction image (ruling A). */
export function planLinks(input: PlanInput): LinkPlan {
  const { request, base, marker, now } = input;
  const removed: Array<{ link: StoredLink; why: RemovedWhy }> = [];
  const added: StoredLink[] = [];
  const given: StoredLink[] = [];
  const notHeld: NotHeldItem[] = [];
  let links: StoredLink[];

  if (request.mode === 'none') {
    links = base.map(canonical);
  } else if (request.mode === 'set') {
    const byIdentity = new Map(base.map(link => [linkIdentity(link), link]));
    links = request.items.map(item => {
      const before = byIdentity.get(item.identity);
      // Given again: the new copy's strings replace the old; the identity's first `recorded` stays (rulings F, G).
      const link = fromResolved(item, before?.recorded ?? now, marker);
      (before ? given : added).push(link);
      return link;
    });
    const kept = new Set(request.items.map(item => item.identity));
    for (const link of base) if (!kept.has(linkIdentity(link))) removed.push({ link, why: 'left out of the list' });
  } else {
    // Every remove item is matched against the set as it stood before any removal (v1.2 rulings §4).
    const taken = new Set<number>();
    for (const item of request.remove) {
      let matched = false;
      base.forEach((link, index) => { if (removeMatches(item, link)) { taken.add(index); matched = true; } });
      if (!matched) notHeld.push(item.echo);
    }
    const slots: Array<StoredLink | null> = base.map((link, index) => taken.has(index) ? null : canonical(link));
    const takenByIdentity = new Map([...taken].map(index => [linkIdentity(base[index]), index]));
    const remaining = new Map<string, number>();
    slots.forEach((link, index) => { if (link) remaining.set(linkIdentity(link), index); });
    const appended: StoredLink[] = [];
    for (const item of request.add) {
      const at = remaining.get(item.identity) ?? takenByIdentity.get(item.identity);
      if (at !== undefined) {
        // An add equal to a held link, or to one the remove took, is that link given again: its `recorded` stays and
        // it keeps its place (§3.3, the refinement kept by the ruling of 15:53).
        const link = fromResolved(item, base[at].recorded, marker);
        slots[at] = link;
        taken.delete(at);
        given.push(link);
      } else {
        const link = fromResolved(item, now, marker);
        appended.push(link);
        added.push(link);
      }
    }
    for (const index of [...taken].sort((a, b) => a - b)) removed.push({ link: base[index], why: 'removed by links_change' });
    links = [...slots.filter((link): link is StoredLink => link !== null), ...appended];
  }

  // A link that did not carry (a different subject) but was given again in this write is in the set, not removed.
  const kept = new Set(links.map(linkIdentity));
  removed.unshift(...input.dropped.filter(entry => !kept.has(linkIdentity(entry.link))));
  const carried = links.filter(link => link.given_for !== marker);
  const report = request.mode !== 'none' || input.reportCarried || removed.length > 0;
  const order = new Map(links.map((link, index) => [link, index]));
  const stored = (list: StoredLink[]) => [...list].sort((a, b) => order.get(a)! - order.get(b)!);
  const addedInOrder = stored(added);
  const givenInOrder = stored(given);
  const result = report ? buildLinksResult({
    added: addedInOrder, given: givenInOrder, carried, removed, not_held: notHeld,
  }) : undefined;
  return { links, value: serializeLinks(links), result,
    observe: { ordered: stored([...added, ...given]), added: addedInOrder, given: givenInOrder },
    identitiesChanged: added.length > 0 || removed.length > 0 };
}

/**
 * §3.3 The merge union (ruling G): links of every source, in source order, less links that point at a merged source.
 * One identity in several sources takes the earliest `recorded` and every other field from one selected copy: the one
 * with the latest `checked` (the first in merge order on a tie), else the first listed source's. No `given_for`: the
 * merged text is new, so every link the merge carries is carried.
 */
export function mergeUnion(sources: StoredLink[][], ownProject: string, sourceNumbers: number[]): {
  union: StoredLink[]; toSources: StoredLink[];
} {
  const own = ownProject.toLowerCase();
  const points = (link: StoredLink) => link.kind === 'entry' && String(link.project).toLowerCase() === own && sourceNumbers.includes(link.n!);
  const groups = new Map<string, StoredLink[]>();
  const toSources = new Map<string, StoredLink>();
  for (const source of sources) {
    for (const link of source) {
      const identity = linkIdentity(link);
      if (points(link)) { if (!toSources.has(identity)) toSources.set(identity, link); continue; }
      const group = groups.get(identity);
      if (group) group.push(link); else groups.set(identity, [link]);
    }
  }
  const union = [...groups.values()].map(copies => {
    const timed = copies.map((link, index) => ({ link, index, time: link.checked !== undefined ? eventTimeMs(link.checked.trim()) : null }));
    const checkedCopies = timed.filter(entry => entry.time !== null);
    const selected = checkedCopies.length
      ? checkedCopies.reduce((best, entry) => entry.time! > best.time! ? entry : best).link
      : copies[0];
    const recorded = copies.map(link => link.recorded).reduce((earliest, value) =>
      (eventTimeMs(value) ?? Infinity) < (eventTimeMs(earliest) ?? Infinity) ? value : earliest);
    const { given_for: _dropped, ...rest } = selected;
    return canonical({ ...rest, recorded });
  });
  return { union, toSources: [...toSources.values()] };
}

/**
 * `not_stored` (§3.3): the submitted links the stored or suggested entry lacks, or holds with other `checked`/`note`.
 * `storedMarker`, given only for a normalized-hash duplicate, adds the links it holds only as carried: the agent has
 * just judged them against this text, and that judgment is recorded nowhere (ruling 6). The stored text can differ from
 * the submitted text (the hash ignores ISO dates and whitespace), so the marker is the stored row's content's.
 */
export function notStoredLinks(request: ResolvedRequest, stored: StoredLink[], storedMarker: string | null = null,
): Array<{ rel: LinkRelation; target: string; kind: LinkKind }> {
  if (request.mode !== 'set') return [];
  const held = new Map(stored.map(link => [linkIdentity(link), link]));
  return request.items.filter(item => {
    const link = held.get(item.identity);
    return !link || link.checked !== item.checked || link.note !== item.note
      || (storedMarker !== null && link.given_for !== storedMarker);
  }).map(item => ({ rel: item.rel, kind: item.target.kind,
    target: item.target.kind === 'citation' ? item.target.text! : item.target.written! }));
}

let clock: () => Date = () => new Date();
/** Tests only: fix the time `recorded` takes, or restore the system clock with no argument. */
export function setLinkClockForTests(next?: () => Date): void { clock = next ?? (() => new Date()); }
/** This write's `recorded` time: UTC, to the second. */
export function linkClock(): string {
  return clock().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The number of an entry ID `<prefix>:<n>`. */
export function entryNumber(entryId: string): number {
  return Number(entryId.slice(entryId.lastIndexOf(':') + 1));
}

// ─── Helpers the write paths share ────────────────────────────────────────────────────────────────────────────

/**
 * A link argument on a database whose state_entries predates migration 23 (a test fixture built from older DDL; this
 * build's openers migrate first) is refused: there is nowhere to store it, and dropping it would lose it silently.
 */
export function requireLinksColumn(db: Database, request: LinkRequest): void {
  if (request.mode !== 'none' && !journalHasLinks(db)) {
    throw new ValidationError('this database has no links column (migration 23 has not run); nothing was stored',
      request.mode === 'change' ? 'links_change' : 'links');
  }
}

/** One entry's stored links, read on the caller's connection (inside its transaction where it has one). */
export function readStoredLinks(db: Database, id: number, where: string): StoredLink[] {
  if (!journalHasLinks(db)) return [];
  const row = db.query<{ links: string | null }, [number]>('SELECT links FROM state_entries WHERE id = ?').get(id);
  return parseStoredLinks(row?.links ?? null, where);
}

/** sams_write: a link to the number the new entry has just taken is a link to itself (checked once it is known). */
export function refuseLinkToNewNumber(request: ResolvedRequest, ownProject: string, n: number): void {
  if (request.mode !== 'set') return;
  const own = ownProject.toLowerCase();
  const self = request.items.find(item => item.target.kind === 'entry' && String(item.target.project).toLowerCase() === own && item.target.n === n);
  if (self) throw new ValidationError(LINK_MESSAGES.self(self.label), 'links');
}

/**
 * `not_stored` for a write that stored nothing: only when a `links` list named something the matched entry lacks.
 * `submittedHash` is the write's content_hash, given on the REINFORCE outcomes: where the matched entry's content_hash
 * equals it, the match is a normalized-hash duplicate (the stored text can differ from the submitted text, so the
 * marker is computed from the stored row's content) and a link it holds only as carried is listed too (ruling 6); the two
 * outcomes that matched by meaning compare as before. One point read of the matched row.
 */
export function notStoredResult(db: Database, request: ResolvedRequest, matched: { id: number; entry_id: string },
  why: NotStoredResult['why'], submittedHash?: string): LinksResult | undefined {
  if (request.mode !== 'set' || !request.items.length || !journalHasLinks(db)) return undefined;
  const row = db.query<{ links: string | null; content: string; content_hash: string }, [number]>(
    'SELECT links, content, content_hash FROM state_entries WHERE id = ?').get(matched.id);
  const stored = parseStoredLinks(row?.links ?? null, matched.entry_id);
  const marker = row && submittedHash !== undefined && row.content_hash === submittedHash ? contentMarker(row.content) : null;
  const links = notStoredLinks(request, stored, marker);
  return links.length ? buildLinksResult({ not_stored: { entry_id: matched.entry_id, why, links } }) : undefined;
}

// ─── Observation hand-off and linking entries (§3.2 Placement, §3.3 linked_from) ───────────────────────────────

/** What a tool handler observes for one write: the links the write gave, in stored order, and the entry as written. */
export interface LinksToObserve {
  entry_id: string;
  /** The entry's version as the write left it: a later version at the check is `not_checked: changed_again`. */
  version: number;
  /** Every link the write gave, in the entry's stored order (added and given together). */
  ordered: StoredLink[];
  added: StoredLink[];
  given: StoredLink[];
}
const toObserve = new WeakMap<LinksResult, LinksToObserve>();
/** The links a write result asks its handler to observe, if any (keyed by the result's `links` object). */
export function linksToObserve(links: LinksResult | undefined): LinksToObserve | undefined {
  return links ? toObserve.get(links) : undefined;
}

/** The `added` items listed from a chosen order, at most twelve, each with its observation where it has one. */
export function listedAdded(links: StoredLink[], observed: (link: StoredLink) => LinkObservationShape | undefined): LinkResultItem[] {
  return links.slice(0, LINK_RESULT_LIST_CAP).map(link => {
    const seen = observed(link);
    return { ...resultItem(link), ...(seen ? { observed: seen } : {}) };
  });
}
/** The `given` items listed from a chosen order, at most twelve, each with its observation where it has one. */
export function listedGiven(links: StoredLink[], observed: (link: StoredLink) => LinkObservationShape | undefined): GivenItem[] {
  return links.slice(0, LINK_RESULT_LIST_CAP).map(link => {
    const seen = observed(link);
    return { ...givenItem(link), ...(seen ? { observed: seen } : {}) };
  });
}

/** At most this many linking-entry rows are listed; `more.linked_from` counts the rest (§3.7). */
export const LINKED_FROM_LISTED = 10;

/**
 * The linking entries' one statement (§3.3): current entries of an active type whose stored links name one of the given
 * entry numbers. The project is matched afterwards against this database's own forms, so a database with no linking
 * row pays no project lookup. The unary `+` on `type` keeps the planner off the type index, so that it reads the partial
 * index of linked current entries (`idx_entries_links_current`); otherwise it walks every current entry and reads its
 * `links` past the content (5,000 entries, none linked: 16 ms against 0.4 ms).
 */
export const LINKED_FROM_SQL = `SELECT se.entry_id AS entry_id, json_extract(j.value, '$.rel') AS rel,
  json_extract(j.value, '$.project') AS project, json_extract(j.value, '$.n') AS n
  FROM state_entries se, json_each(se.links) j
  WHERE se.links IS NOT NULL AND se.invalid_at IS NULL AND +se.type IN (${ENTRY_TYPES.map(type => `'${type}'`).join(', ')})
    AND json_extract(j.value, '$.kind') = 'entry'
    AND json_extract(j.value, '$.n') IN (SELECT value FROM json_each(?))`;

export interface LinkedFromOutcome { value: LinkedFromResult; more?: number }

/**
 * §3.3 `linked_from`, run by the write functions after COMMIT: one row per linking entry, relation and named entry,
 * in order of the linking entry's number, relation (`relies_on` first) and the named entry's number. Undefined when
 * none is found (the key is then omitted, ruling E); `{ not_checked: 'fault' }`, with no count, when the query fails.
 * `named` are the changed entries of this database: the updated or superseded entry, or each merge source.
 */
export function linkedFrom(db: Database, named: Array<{ entry_id: string }>): LinkedFromOutcome | undefined {
  if (!named.length || !journalHasLinks(db)) return undefined;
  try {
    const byNumber = new Map(named.map(entry => [entryNumber(entry.entry_id), entry.entry_id]));
    const rows = db.query<{ entry_id: string; rel: LinkRelation; project: string; n: number }, [string]>(LINKED_FROM_SQL)
      .all(JSON.stringify([...byNumber.keys()]));
    if (!rows.length) return undefined;
    const own = ownIdForms(db); // a stored ID compared with ID forms only, never with the name (final read, H2)
    const seen = new Set<string>();
    const found = rows.filter(row => {
      if (!own.has(String(row.project).toLowerCase())) return false;
      const key = `${row.entry_id}\u0000${row.rel}\u0000${row.n}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => entryNumber(a.entry_id) - entryNumber(b.entry_id)
      || LINK_RELATIONS.indexOf(a.rel) - LINK_RELATIONS.indexOf(b.rel) || a.n - b.n);
    if (!found.length) return undefined;
    return {
      value: { count: found.length, scope: LINKED_FROM_SCOPE,
        entries: found.slice(0, LINKED_FROM_LISTED).map(row => ({ entry_id: row.entry_id, rel: row.rel, names: byNumber.get(row.n)! })) },
      ...(found.length > LINKED_FROM_LISTED ? { more: found.length - LINKED_FROM_LISTED } : {}),
    };
  } catch {
    return { value: { not_checked: 'fault' } };
  }
}

/**
 * The write result's `links` key: the plan's lists, then `linked_from`, then `more` (§3.3's order); and, when the write
 * gave links, the record its tool handler observes them from. `written` is the entry as the write left it.
 */
export function finishLinks(plan: LinkPlan | undefined, linked: LinkedFromOutcome | undefined,
  written: { entry_id: string; version: number }): LinksResult | undefined {
  let result = plan?.result;
  if (linked) {
    const { more, ...lists } = result ?? {};
    const merged = { ...(more ?? {}), ...(linked.more ? { linked_from: linked.more } : {}) };
    result = { ...lists, linked_from: linked.value, ...(Object.keys(merged).length ? { more: merged } : {}) };
  }
  if (result && plan && plan.observe.ordered.length) toObserve.set(result, { ...written, ...plan.observe });
  return result;
}
