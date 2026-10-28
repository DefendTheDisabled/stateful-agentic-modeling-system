/**
 * CP-stm-109 C9: the dropped-text receipt of a content-changing write.
 * Author: Partner-Opus 2026-10-28
 *
 * A writer that regenerates a long text cannot see what it left out: an absence is not salient on rereading. This
 * receipt makes it a short explicit list. After the `sams_update` tool changes content, or the `sams_supersede` /
 * `sams_merge` tool writes a successor, it lists each sentence of the old text that is not kept word for word and whose distinctive
 * words mostly (half or more) appear neither in the new text nor in the current texts of this project's entries the
 * new text cites. When the writer also replaced its summary, the old summary's sentences are tested the same way
 * against the new summary, the new text and those entries. The writer judges each line: a removal the request or the
 * current state calls for, or a loss to restore or carry to its holder.
 *
 * The rule is report 71's frozen receipt rule (rewrite-census harness/receipt.ts: sentence split, Myers sentence
 * diff, distinctive tokens, share below one half) with whitespace-insensitive matching and the summary check:
 * calibration variant V1, `Artifacts_Agents/evidence/cp109/c9/calibration/` (registration de95fe6d, results
 * 3003d28f). It is lexical: a sentence reworded with its words kept is not listed, even when a qualifier inside it is
 * lost. A listed sentence may keep its meaning in other words or be a warranted removal: on the census's broad
 * rewrites about one listed sentence in five held a graded loss, and the rest were not graded separately.
 */
import type { Database } from 'bun:sqlite';
import { ownCitationPattern, ownProjectForms, resolveOwnNumbers } from '../core/citations.js';

/** The receipt's model-visible note: what the lines are and the judgement each needs. */
export const DROPPED_NOTE =
  'Each line is a sentence of the old text (under summary, of its old summary) whose distinctive words mostly appear neither in the new text nor in the current entries it cites. Check each against the new text before changing anything: its meaning may survive in other words, its removal may be what the request or the current state calls for, or it may be lost. Change nothing for the first two. For a loss, restore it, or carry it into the entry that should hold it and cite that entry. Report what you removed on purpose, what you restored, and any line you could not settle.';

/**
 * At most this many lines per list; the rest are counted. Long enough to show every line of a long synthesis rewrite
 * (R022: 16 lines on T, 27 on the historical write, its keyed losses at lines 13-24), which is where losses are.
 */
export const DROPPED_MAX_CONTENT_LINES = 40;
export const DROPPED_MAX_SUMMARY_LINES = 8;
/** A listed sentence is clipped to this many characters. */
export const DROPPED_LINE_CHARS = 300;
/** At most this many cited entries are read as places the old text may now live. */
const MAX_CITED_ENTRIES = 25;

export interface DroppedReceipt {
  note: string;
  /** Old sentences kept word for word, of all old sentences: how much of the old text the write rewrote. */
  kept_verbatim: string;
  content?: string[];
  summary?: string[];
  /** Lines not shown because a list reached its limit. */
  more?: number;
}

/** Report 71's sentence split: up to and including terminal punctuation and its spaces, or a line end. */
export function sentencesOf(text: string): string[] {
  return text.match(/[^\n]*?(?:[.!?](?:\s+|$)|\n|$)/g)?.filter(s => s.length > 0) ?? [];
}

/**
 * Report 71's distinctive tokens: backticked spans, and tokens holding a digit, a colon between word characters, or a
 * word of six or more letters (internal hyphens, slashes and apostrophes allowed); case-folded, edge punctuation off.
 */
export function distinctiveTokens(sentence: string): string[] {
  const out = new Set<string>();
  for (const m of sentence.matchAll(/`[^`]+`/g)) out.add(m[0].slice(1, -1).toLowerCase());
  for (let t of sentence.replace(/`[^`]+`/g, ' ').split(/\s+/)) {
    t = t.replace(/^[("'\[]+|[)"'\],.;:!?]+$/g, '');
    if (!t) continue;
    if (/\d/.test(t) || /\w:\w/.test(t) || /^[A-Za-z][A-Za-z'\/-]{5,}$/.test(t)) out.add(t.toLowerCase());
  }
  return [...out];
}

/** Which of `a` are kept, in order, in `b` (Myers shortest edit script over sentences; report 71's implementation). */
export function keptInOrder(a: string[], b: string[]): boolean[] {
  const n = a.length, m = b.length, max = n + m, off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  trace.push(v.slice());
  const kept = new Array<boolean>(n).fill(false);
  let x = n, y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && vd[off + k - 1] < vd[off + k + 1])) ? k + 1 : k - 1;
    const prevX = vd[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { kept[x - 1] = true; x--; y--; }
    if (d === 0) break;
    if (x === prevX) y--; else x--;
  }
  while (x > 0 && y > 0) { kept[x - 1] = true; x--; y--; }
  return kept;
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, '');
const clip = (s: string) => (s.length > DROPPED_LINE_CHARS ? `${s.slice(0, DROPPED_LINE_CHARS - 1)}…` : s);

/** The old sentences the rule lists, and how many old sentences the new text keeps word for word. */
export function listDropped(oldText: string, newText: string, elsewhere: string): { listed: string[]; kept: number; total: number } {
  const units = sentencesOf(oldText);
  const kept = keptInOrder(units, sentencesOf(newText));
  const hay = squash(`${newText}\n${elsewhere}`);
  const listed: string[] = [];
  let keptCount = 0, total = 0;
  units.forEach((u, i) => {
    if (!u.trim()) return;
    total++;
    if (kept[i]) { keptCount++; return; }
    const toks = distinctiveTokens(u);
    if (!toks.length) return;
    const present = toks.filter(t => hay.includes(squash(t))).length;
    if (present / toks.length < 0.5) listed.push(u.trim());
  });
  return { listed, kept: keptCount, total };
}

/**
 * Texts of this project's entries that `text` cites in display form and that are current, except `exclude` (row ids).
 * A superseded, invalidated or eliminated row does not count: its words are no evidence that the claim is still held.
 */
export function citedTexts(db: Database, text: string, exclude: readonly number[]): string[] {
  const forms = ownProjectForms(db);
  if (!forms.name) return [];
  const numbers = [...new Set([...text.matchAll(ownCitationPattern(forms.name, forms.uuid))].map(m => m[1]))].slice(0, MAX_CITED_ENTRIES * 2);
  const rows = [...resolveOwnNumbers(db, forms, numbers).values()].filter((r): r is NonNullable<typeof r> =>
    !!r && !exclude.includes(r.id) && r.invalid_at === null && r.epistemic_status !== 'superseded' && r.epistemic_status !== 'eliminated');
  const ids = [...new Set(rows.map(r => r.id))].slice(0, MAX_CITED_ENTRIES);
  if (!ids.length) return [];
  return db.query<{ content: string; compact_summary: string | null }, [string]>(
    'SELECT content, compact_summary FROM state_entries WHERE id IN (SELECT value FROM json_each(?))',
  ).all(JSON.stringify(ids)).map(r => `${r.content}\n${r.compact_summary ?? ''}`);
}

export interface DroppedInput {
  oldContent: string;
  newContent: string;
  /** Set only when the writer replaced the summary with its own text; otherwise no summary lines. */
  oldSummary?: string | null;
  newSummary?: string | null;
  /** Row ids whose text must not count as a place the old text lives: the written entry and what it replaces. */
  exclude: readonly number[];
}

/** The receipt, or undefined when nothing is listed. Read-only; call after the write commits. */
export function droppedReceipt(db: Database, input: DroppedInput): DroppedReceipt | undefined {
  const contentChanged = input.oldContent !== input.newContent;
  const summaryReplaced = !!input.oldSummary && !!input.newSummary && input.oldSummary !== input.newSummary;
  if (!contentChanged && !summaryReplaced) return undefined;
  const elsewhere = citedTexts(db, input.newContent, input.exclude).join('\n');
  const body = contentChanged ? listDropped(input.oldContent, input.newContent, elsewhere) : { listed: [], kept: 0, total: 0 };
  const summary = summaryReplaced ? listDropped(input.oldSummary!, input.newSummary!, `${input.newContent}\n${elsewhere}`).listed : [];
  if (!body.listed.length && !summary.length) return undefined;
  const more = Math.max(0, body.listed.length - DROPPED_MAX_CONTENT_LINES) + Math.max(0, summary.length - DROPPED_MAX_SUMMARY_LINES);
  return {
    note: DROPPED_NOTE,
    kept_verbatim: contentChanged ? `${body.kept} of ${body.total} old sentences` : 'content unchanged',
    ...(body.listed.length ? { content: body.listed.slice(0, DROPPED_MAX_CONTENT_LINES).map(clip) } : {}),
    ...(summary.length ? { summary: summary.slice(0, DROPPED_MAX_SUMMARY_LINES).map(clip) } : {}),
    ...(more ? { more } : {}),
  };
}

/**
 * This project's row for an entry ID in display or stored form (`<name>:<n>`, `<uuid>:<n>`), resolved as the read
 * tools resolve it (core/citations.ts resolveOwnNumbers); null for another project's prefix or no such active entry.
 */
function ownRowId(db: Database, entryId: string): number | null {
  const at = entryId.lastIndexOf(':');
  if (at <= 0) return null;
  const prefix = entryId.slice(0, at), number = entryId.slice(at + 1);
  if (!/^[1-9][0-9]*$/.test(number)) return null;
  const forms = ownProjectForms(db);
  if (!forms.prefixes.some(p => p.toLowerCase() === prefix.toLowerCase())) return null;
  return resolveOwnNumbers(db, forms, [number]).get(number)?.id ?? null;
}

// --- Tool-layer use --------------------------------------------------------------------------------------------
// The sams_update / sams_supersede / sams_merge tools add the receipt; the core write functions do not, because
// other callers check their exact outputs (CP-060's agent-identity verifier, the exact-key write tests).

/** What the receipt compares against, read before the write. */
export interface DroppedBefore { ids: number[]; content: string; summary: string | null }

/**
 * Read the entries a write will change, before it runs. Undefined (no receipt) for an entry in another project
 * (`target_project`) or one this database does not hold; the write itself reports that case.
 */
export function droppedBefore(db: Database, entryIds: readonly unknown[], targetProject?: unknown): DroppedBefore | undefined {
  if (targetProject !== undefined && targetProject !== null && targetProject !== '') return undefined;
  try {
    const rows: { id: number; content: string; compact_summary: string | null }[] = [];
    for (const id of entryIds) {
      if (typeof id !== 'string') return undefined;
      const rowId = ownRowId(db, id);
      if (rowId === null) return undefined;
      const row = db.query<{ id: number; content: string; compact_summary: string | null }, [number]>(
        'SELECT id, content, compact_summary FROM state_entries WHERE id = ?').get(rowId);
      if (!row) return undefined;
      rows.push(row);
    }
    if (!rows.length) return undefined;
    return { ids: rows.map(r => r.id), content: rows.map(r => r.content).join('\n\n'), summary: rows.length === 1 ? rows[0].compact_summary : null };
  } catch { return undefined; }
}

/**
 * The receipt for a committed write, from what `droppedBefore` read and the written entry. The summary is compared
 * only when the writer's own summary replaced it (metadata `compact_summary_source` 'agent_generated'). Nonfatal:
 * a failure here never fails the write that already committed.
 */
export function droppedAfter(db: Database, before: DroppedBefore, writtenEntryId: unknown): DroppedReceipt | undefined {
  try {
    if (typeof writtenEntryId !== 'string') return undefined;
    const rowId = ownRowId(db, writtenEntryId);
    if (rowId === null) return undefined;
    const row = db.query<{ id: number; content: string; compact_summary: string | null; metadata: string | null }, [number]>(
      'SELECT id, content, compact_summary, metadata FROM state_entries WHERE id = ?').get(rowId);
    if (!row) return undefined;
    const agentSummary = JSON.parse(row.metadata ?? '{}').compact_summary_source === 'agent_generated';
    return droppedReceipt(db, {
      oldContent: before.content, newContent: row.content,
      oldSummary: before.summary, newSummary: agentSummary ? row.compact_summary : null,
      exclude: [...before.ids, row.id],
    });
  } catch { return undefined; }
}

/** The tool output with `dropped` added before CP-096's `content_edits` receipt, which stays the last key. */
export function withDropped<T extends object>(result: T, dropped: DroppedReceipt | undefined): T {
  if (!dropped || 'error' in result) return result;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (key === 'content_edits') out.dropped = dropped;
    out[key] = value;
  }
  if (!('dropped' in out)) out.dropped = dropped;
  return out as T;
}
