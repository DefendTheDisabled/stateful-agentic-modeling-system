/**
 * CP-stm-109 C2: `sams_citers`, state-manager's citer lookup for Cascade review.
 * Author: Partner-Opus (ses_e804b74a4ffej5J9MkIU2jhlyn) 2026-10-27
 *
 * It replaces the GLOB recipe state-manager.md carried at 2e87a36 (Cascade review: build a scoped read-only
 * `sams_sql` scan for the entry's number in citation shapes, then a second scan for summary-only restatements).
 * It lists the current entries of this project whose content or compact_summary cites the given entries, classed by
 * how certain the citation is, and, given phrases, the entries that contain one without citing (restatements:
 * `sams_search` does not match summaries). Read-only. State-manager's alone: SAMS_WRITE_TOOLS gates it, as it gates
 * the read/record tool sams_finding, because cascade review is state-manager's duty and every other agent would pay
 * for its description on every request.
 *
 * An occurrence is the target's number as a whole digit run. In every listed shape no letter, digit or `_` follows it.
 *   display       own name or UUID, then `:` (ownCitationPattern's boundaries, CP-stm-100)                   -> cites
 *   display_list  later in a list after an own display citation, reached by `/` or by `, :`:
 *                 `<own>:1136/1137`, `<own>:1239, :1241`                                                   -> cites
 *   list          the same list reached by a comma without a colon (`<own>:1039, 105 entries` can be a count) -> may_cite
 *   bare_colon    `:<n>` with no name before the colon                                                    -> may_cite
 *   joined        a letter directly before, unless the token is 7+ hex characters (a commit hash)        -> may_cite
 *   slash         `<digits>/<n>` or `<n>/<digits>`                                                         -> may_cite
 *   runon         a letter, then `.`, `;`, `,` or `)`, directly before                                     -> may_cite
 * Not listed: any other `<prefix>:` (another project's entry, `x.ts:`, a time) or a list after one, a decimal, a
 * count and a number written alone. Calibration: Artifacts_Agents/evidence/cp109/c2/calibration/ — occurrences.py is a
 * second implementation of these rules, cases.json the expectations registered before this module first ran.
 */
import type { Database } from 'bun:sqlite';
import { ownProjectForms, resolveOwnNumbers, type OwnAddressRow, type OwnProjectForms } from '../core/citations.js';
import { findReplacements } from '../core/replacement.js';
import { ValidationError } from '../errors.js';
import { ENTRY_TYPES } from '../types.js';

export const CITERS_MAX_TARGETS = 20;
export const CITERS_MAX_PHRASES = 5;
export const CITERS_MIN_PHRASE_CHARS = 4;
/** Matches shown per entry; the rest are counted in `more_matches`. */
export const CITERS_MATCHES_SHOWN = 3;
/** Characters of text kept on each side of a match. */
export const CITERS_CONTEXT_CHARS = 100;

// --- Model-visible text (prompt-craft: the tool's single home for what its output means) ----------------------------

export const CITERS_DESCRIPTION =
  "Find the current entries in this project that cite the given entries, for Cascade review, with excerpts around the matches. Each entry's `refers` says how: `cites` is a citation in display or UUID form (`<project>:<n>`, also a later number in a list such as `state-model:1136/1137` or `state-model:1136, :1137`); `may_cite` is only the number in an older shape — after a bare colon, joined to a word, beside a slash, after a word and a stop with no space, or after a comma in such a list (`:1137`, `Evaluation1137`, `1136/1137`, `deployment.1137`, `state-model:1136, 1137`) — which can also be a count, a code line or another project's entry, so read the match before treating it as a citation; `restates` is an entry that cites none of them but contains one of `phrases` in its content or compact_summary, which finds restatements `sams_search` cannot, since it does not match summaries. Each entry also gives its version, injection priority, foundational flag and `startindex-` marks, and `limits` says what the search cannot find.";

export const CITERS_ARGS = {
  entry_ids: "Entries whose citers to find: this project's IDs (`<project>:<n>`), current or replaced.",
  phrases: "Optional phrases of at least 4 characters, such as a changed claim's distinctive figures or wording, matched case-insensitively in content and compact_summary.",
} as const;

export const CITERS_LIMITS =
  "This project's current entries only, in the shapes `refers` names. List matching reads only the 2,000 characters before each number: in a list longer than that, a member may be missed or reported only as `may_cite`. Not found: citations in other projects, a number written alone or inside a hex token of 7 or more characters (as in a commit hash), and restatements worded differently from the phrases.";

// --- Shapes ----------------------------------------------------------------------------------------------------------

export type CiterShape = 'display' | 'display_list' | 'list' | 'bare_colon' | 'joined' | 'slash' | 'runon';
const CERTAIN: ReadonlySet<CiterShape> = new Set(['display', 'display_list']);

const escapePattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface ShapeMatcher { display: RegExp; displayList: RegExp; list: RegExp }

/** The own-project halves of the rules: display and display-list endings of the text before an occurrence. */
export function shapeMatcher(forms: Pick<OwnProjectForms, 'name' | 'uuid'>): ShapeMatcher {
  const names = [...new Set([forms.name, forms.uuid].filter((value): value is string => !!value))].map(escapePattern);
  const alts = names.length ? names.join('|') : '(?!)';
  return {
    display: new RegExp(`(?<![A-Za-z0-9_.-])(?:${alts}):$`, 'i'),
    displayList: new RegExp(`(?<![A-Za-z0-9_.-])(?:${alts}):\\d+(?:(?:/|, ?):?\\d+)*(?:/:?|, ?:)$`, 'i'),
    list: new RegExp(`(?<![A-Za-z0-9_.-])(?:${alts}):\\d+(?:(?:/|, ?):?\\d+)*, ?$`, 'i'),
  };
}

const OTHER_PREFIX = /[A-Za-z0-9_.-]:$/;
const OTHER_LIST = /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+:\d+(?:(?:\/|, ?):?\d+)*(?:\/|, ?):?$/;
/** Text before an occurrence that the rules read (the calibration reference reads the same window). List rules see
 *  only these characters immediately before each number: if a list's project prefix is not wholly inside them, a member
 *  may be missed or reported only through a fallback shape such as `slash` (CP-stm-109 audit F1; the comma case is
 *  pinned in tests/read/cp109-citers.test.ts; CITERS_LIMITS states it). */
const PRE_WINDOW = 2000;

/** The shape of the occurrence `text.slice(start, end)` (a whole digit run), or null when it is not listed. */
export function classifyOccurrence(text: string, start: number, end: number, m: ShapeMatcher): CiterShape | null {
  const alnumAfter = /[A-Za-z0-9_]/.test(text.charAt(end));
  const pre = text.slice(Math.max(0, start - PRE_WINDOW), start);
  if (m.display.test(pre)) return alnumAfter ? null : 'display';
  if (m.displayList.test(pre)) return alnumAfter ? null : 'display_list';
  if (m.list.test(pre)) return alnumAfter ? null : 'list';
  if (OTHER_PREFIX.test(pre) || OTHER_LIST.test(pre) || alnumAfter) return null;
  if (pre.endsWith(':')) return 'bare_colon';
  if (/[A-Za-z]$/.test(pre)) {
    let s = start;
    while (s > 0 && /[A-Za-z0-9]/.test(text.charAt(s - 1))) s--;
    return /^[0-9a-f]{7,}$/i.test(text.slice(s, end)) ? null : 'joined';
  }
  if (/\d\/$/.test(pre) || /^\/:?\d/.test(text.slice(end, end + 3))) return 'slash';
  if (/[A-Za-z][.;,)]$/.test(pre)) return 'runon';
  return null;
}

// --- Lookup ----------------------------------------------------------------------------------------------------------

export interface CitersInput { entry_ids: string[]; phrases?: string[] }

export interface CiterTarget {
  entry_id: string;
  title?: string;
  status?: 'current' | 'replaced';
  current_successor?: string | null;
  error?: string;
}

export interface CiterMatch {
  of?: string;
  form?: CiterShape;
  phrase?: string;
  field: 'content' | 'compact_summary';
  text: string;
}

export interface CiterRow {
  entry_id: string;
  title: string;
  type: string;
  section: string | null;
  version: number;
  injection_priority: string;
  foundational: boolean;
  epistemic_status: string;
  marks: string[];
  refers: 'cites' | 'may_cite' | 'restates';
  matches: CiterMatch[];
  more_matches?: number;
}

export interface CitersResult {
  targets: CiterTarget[];
  counts: { cites: number; may_cite: number; restates: number };
  limits: string;
  entries: CiterRow[];
}

interface Row {
  id: number; entry_id: string; title: string; type: string; section: string | null; version: number;
  injection_priority: string; foundational: number; epistemic_status: string; tags: string | null;
  content: string; compact_summary: string | null;
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function around(text: string, start: number, end: number): string {
  let a = Math.max(0, start - CITERS_CONTEXT_CHARS);
  let b = Math.min(text.length, end + CITERS_CONTEXT_CHARS);
  if (a > 0 && isLowSurrogate(text.charCodeAt(a))) a--;
  if (b < text.length && isLowSurrogate(text.charCodeAt(b))) b++;
  return `${a > 0 ? '…' : ''}${text.slice(a, b).replace(/\s+/g, ' ')}${b < text.length ? '…' : ''}`;
}

const REFERS_ORDER = { cites: 0, may_cite: 1, restates: 2 } as const;

/** The declared argument bounds, enforced here as well as in the tool schema: a host need not validate tool
 *  arguments against the schema, and the bounds limit the scan's work (CP-stm-109 audit F2). */
function checkCitersInput(input: CitersInput): void {
  const ids: unknown = input?.entry_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > CITERS_MAX_TARGETS || !ids.every(id => typeof id === 'string')) {
    throw new ValidationError(`give 1 to ${CITERS_MAX_TARGETS} entry IDs, each a string`, 'entry_ids');
  }
  const phrases: unknown = input.phrases;
  if (phrases !== undefined && (!Array.isArray(phrases) || phrases.length > CITERS_MAX_PHRASES
    || !phrases.every(p => typeof p === 'string' && p.length >= CITERS_MIN_PHRASE_CHARS))) {
    throw new ValidationError(`give at most ${CITERS_MAX_PHRASES} phrases, each at least ${CITERS_MIN_PHRASE_CHARS} characters`, 'phrases');
  }
}

/** The citers of `input.entry_ids` in `db` (this project's database), and restatements of `input.phrases`. */
export function findCiters(db: Database, input: CitersInput): CitersResult {
  checkCitersInput(input);
  const forms = ownProjectForms(db);
  const display = (stored: string): string => (forms.name ? `${forms.name}:${stored.slice(stored.lastIndexOf(':') + 1)}` : stored);
  const prefixes = forms.prefixes.map(p => p.toLowerCase());
  const targets: CiterTarget[] = [];
  const wanted: { number: string; label: string }[] = [];
  const parsed = input.entry_ids.map(raw => {
    const m = /^(.+):([1-9][0-9]*)$/.exec(raw.trim());
    return m && prefixes.includes(m[1].toLowerCase()) ? m[2] : null;
  });
  const resolved = resolveOwnNumbers(db, forms, parsed.filter((n): n is string => n !== null));
  const targetRows = new Map<number, { row: OwnAddressRow; shown: CiterTarget; number: string }>();
  input.entry_ids.forEach((raw, i) => {
    const number = parsed[i];
    if (number === null) { targets.push({ entry_id: raw, error: "not an entry ID of this project; sams_citers reads this project's entries only" }); return; }
    const row = resolved.get(number);
    if (!row) { targets.push({ entry_id: raw, error: 'no entry with this ID' }); return; }
    if (targetRows.has(row.id)) return;
    const shown: CiterTarget = { entry_id: display(row.entry_id) };
    targets.push(shown);
    targetRows.set(row.id, { row, shown, number });
    wanted.push({ number, label: shown.entry_id });
  });
  const replacedIds = [...targetRows.values()].filter(t => t.row.invalid_at !== null).map(t => t.row.id);
  const successors = replacedIds.length ? findReplacements(db, replacedIds) : new Map<number, { current: string | null }>();
  const titleOf = db.query<{ title: string }, [number]>('SELECT title FROM state_entries WHERE id = ?');
  for (const [id, { row, shown }] of targetRows) {
    shown.title = titleOf.get(id)?.title ?? '';
    shown.status = row.invalid_at === null ? 'current' : 'replaced';
    if (row.invalid_at !== null) {
      const current = successors.get(id)?.current ?? null;
      shown.current_successor = current ? display(current) : null;
    }
  }

  const phrases = [...new Set((input.phrases ?? []).map(p => p.trim()).filter(p => p.length >= CITERS_MIN_PHRASE_CHARS))];
  const typeList = ENTRY_TYPES.map(() => '?').join(',');
  let sql = `SELECT id, entry_id, title, type, section, version, injection_priority, foundational, epistemic_status, tags, content, compact_summary
    FROM state_entries WHERE invalid_at IS NULL AND type IN (${typeList})`;
  const params: (string | number)[] = [...ENTRY_TYPES];
  if (!phrases.length) {
    if (!wanted.length) return finish([]);
    sql += ` AND (${wanted.map(() => "instr(content, ?) > 0 OR instr(COALESCE(compact_summary, ''), ?) > 0").join(' OR ')})`;
    for (const w of wanted) params.push(w.number, w.number);
  }
  const rows = db.query<Row, (string | number)[]>(`${sql} ORDER BY id`).all(...params);

  const matcher = shapeMatcher(forms);
  const numberPatterns = wanted.map(w => ({ ...w, re: new RegExp(`(?<!\\d)${w.number}(?!\\d)`, 'g') }));
  const phrasePatterns = phrases.map(p => ({ phrase: p, re: new RegExp(escapePattern(p), 'giu') }));
  const out: CiterRow[] = [];
  for (const row of rows) {
    // A target is not its own citer, and its own wording is not a restatement; but it can cite another target named
    // in the same call, and a cascade over several entries needs that link (field miss: opencode-pr:2251).
    const ownNumber = targetRows.get(row.id)?.number;
    const rowNumbers = ownNumber === undefined ? numberPatterns : numberPatterns.filter(w => w.number !== ownNumber);
    const rowPhrases = ownNumber === undefined ? phrasePatterns : [];
    if (!rowNumbers.length && !rowPhrases.length) continue;
    const certain: CiterMatch[] = [];
    const possible: CiterMatch[] = [];
    const phraseHits: CiterMatch[] = [];
    for (const [field, text] of [['content', row.content ?? ''], ['compact_summary', row.compact_summary ?? '']] as const) {
      for (const w of rowNumbers) {
        if (!text.includes(w.number)) continue;
        w.re.lastIndex = 0;
        for (let m = w.re.exec(text); m; m = w.re.exec(text)) {
          const form = classifyOccurrence(text, m.index, m.index + w.number.length, matcher);
          if (!form) continue;
          (CERTAIN.has(form) ? certain : possible).push({ of: w.label, form, field, text: around(text, m.index, m.index + w.number.length) });
        }
      }
      for (const p of rowPhrases) {
        p.re.lastIndex = 0;
        const m = p.re.exec(text);
        if (m) phraseHits.push({ phrase: p.phrase, field, text: around(text, m.index, m.index + m[0].length) });
      }
    }
    const refers = certain.length ? 'cites' : possible.length ? 'may_cite' : phraseHits.length ? 'restates' : null;
    if (!refers) continue;
    const matches = [...certain, ...possible, ...phraseHits];
    let marks: string[] = [];
    try { const tags = JSON.parse(row.tags ?? '[]'); if (Array.isArray(tags)) marks = tags.filter((t): t is string => typeof t === 'string' && t.startsWith('startindex-')); } catch { marks = []; }
    out.push({
      entry_id: display(row.entry_id), title: row.title, type: row.type, section: row.section, version: row.version,
      injection_priority: row.injection_priority, foundational: !!row.foundational, epistemic_status: row.epistemic_status, marks, refers,
      matches: matches.slice(0, CITERS_MATCHES_SHOWN),
      ...(matches.length > CITERS_MATCHES_SHOWN ? { more_matches: matches.length - CITERS_MATCHES_SHOWN } : {}),
    });
  }
  out.sort((a, b) => REFERS_ORDER[a.refers] - REFERS_ORDER[b.refers]
    || Number(b.injection_priority === 'ALWAYS_LOADED') - Number(a.injection_priority === 'ALWAYS_LOADED')
    || Number(a.entry_id.slice(a.entry_id.lastIndexOf(':') + 1)) - Number(b.entry_id.slice(b.entry_id.lastIndexOf(':') + 1)));
  return finish(out);

  function finish(entries: CiterRow[]): CitersResult {
    const count = (r: CiterRow['refers']): number => entries.filter(e => e.refers === r).length;
    return { targets, counts: { cites: count('cites'), may_cite: count('may_cite'), restates: count('restates') }, limits: CITERS_LIMITS, entries };
  }
}
