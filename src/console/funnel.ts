/**
 * CP-stm-104 §3.2 queue health (b): the SAMS check funnel — lines written (the block ending a subagent session's
 * stored final message), forwarded (report lines under a SAMS check heading in a state-manager session's opening
 * request, its first user message with non-synthetic text: CP-stm-120 M4) and recorded (this loop's L1 rows) — read
 * from the host's stored messages within fixed bounds. Missing or bounded sources make the figures partial or unknown, never zero.
 */
import type { Database } from 'bun:sqlite';
import { normalizeLine } from '../repair/keys.js';
import { once } from './sql.js';

export const FUNNEL_MAX_SUBAGENT_SESSIONS = 2000;
export const FUNNEL_MAX_SM_OPENINGS = 1000;
export const FUNNEL_MAX_MESSAGE_BYTES = 64 * 1024;
const FORWARD_WINDOW_MS = 7 * 24 * 3600 * 1000;

export interface FunnelLine { kind: 'misled' | 'stale' | 'unfindable'; line: string; entry: string; session: string; at: number }
export interface Funnel {
  state: 'complete' | 'partial' | 'unknown';
  reason?: string;
  /** Null when the host store could not be read (unknown, not zero). */
  written: number | null; written_by_kind: Record<string, number>; sent_markers: number | null;
  forwarded: number | null; recorded: number; misled_ratings: number;
  forwarded_share_within_7_days: number | null;
  examples: { written: string[]; not_forwarded: string[] };
}

const LINE = /^\s*[-*]?\s*(misled|stale|unfindable):\s*(\S+)/i;

/** The SAMS check lines of a message's text: those after its last `SAMS check:` heading, outside code fences and quotes. */
export function writtenLines(text: string): { lines: Array<{ kind: FunnelLine['kind']; line: string; entry: string }>; sent: boolean } {
  const rows = text.split(/\r?\n/);
  let fence = false;
  let start = -1;
  let sent = false;
  rows.forEach((row, i) => {
    if (/^\s*```/.test(row)) { fence = !fence; return; }
    if (fence || /^\s*>/.test(row)) return;
    if (/^\s*SAMS check:\s*sent to state-manager\s*$/i.test(row)) sent = true;
    else if (/^\s*SAMS check:\s*$/i.test(row)) start = i;
  });
  if (start < 0) return { lines: [], sent };
  const lines: Array<{ kind: FunnelLine['kind']; line: string; entry: string }> = [];
  const rest = rows.slice(start + 1);
  let i = 0;
  for (; i < rest.length; i++) {
    const row = rest[i];
    if (/^\s*```/.test(row) || /^\s*>/.test(row)) break;
    const match = LINE.exec(row);
    if (!match) { if (row.trim() === '' || /^\s{2,}/.test(row)) continue; break; }
    lines.push({ kind: match[1].toLowerCase() as FunnelLine['kind'], line: normalizeLine(row), entry: match[2].replace(/[.,;)]+$/, '') });
  }
  // Audit F15: a block counts as written only when it ends the message (an example followed by prose does not).
  if (rest.slice(i).some(row => row.trim() !== '')) return { lines: [], sent };
  return { lines, sent };
}

/**
 * CP-stm-120 M4: a heading that introduces SAMS check lines in a request: a line beginning `SAMS check` and ending with a
 * colon, as directors write it (`SAMS check reports:`, `SAMS check (forwarded verbatim from my subagent):`, `SAMS check:`),
 * optionally bold or a Markdown heading. A sentence that only mentions SAMS check, or `SAMS check: sent to state-manager`, is not one.
 */
const FORWARD_HEADING = /^\s*(?:#{1,6}\s+)?\**\s*SAMS check\b[^\n]*:\s*\**\s*$/i;

/**
 * The SAMS check lines an opening message forwards (CP-stm-120 M4): the report lines (`misled:`, `stale:`, `unfindable:`,
 * the line contract) that directly follow any SAMS check heading, outside code fences and quotes. Blank lines may precede
 * the first line; a blank line after lines, or any other line, ends the block.
 */
export function forwardedLines(text: string): string[] {
  const out: string[] = [];
  // A code fence opens with three or more backticks or tildes and closes only on a bare run of the same character at
  // least as long (CommonMark), so an example nested in a longer fence or written with tildes stays inside it.
  let fence: { ch: string; len: number } | null = null, under = false, taken = 0;
  for (const row of text.split(/\r?\n/)) {
    const delimiter = /^\s*(`{3,}|~{3,})(.*)$/.exec(row);
    if (delimiter) {
      const run = delimiter[1];
      if (!fence) { fence = { ch: run[0], len: run.length }; under = false; }
      else if (run[0] === fence.ch && run.length >= fence.len && delimiter[2].trim() === '') fence = null;
      continue;
    }
    if (fence || /^\s*>/.test(row)) { under = false; continue; }
    if (FORWARD_HEADING.test(row)) { under = true; taken = 0; continue; }
    if (!under) continue;
    if (LINE.test(row)) { out.push(normalizeLine(row)); taken++; continue; }
    if (row.trim() === '') { if (taken) under = false; continue; }
    under = false;
  }
  return out;
}

/** The last (or first) `max` UTF-8 bytes of a text, cut at a character boundary. */
function clipUtf8(text: string, max: number, keepEnd: boolean): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max) return text;
  let slice = keepEnd ? buffer.subarray(buffer.length - max) : buffer.subarray(0, max);
  // Drop a split character at the cut edge.
  const decoded = slice.toString('utf8');
  return keepEnd ? decoded.replace(/^\uFFFD+/, '') : decoded.replace(/\uFFFD+$/, '');
}

export interface FunnelInput {
  db: Database; hostDb: Database | null; sinceMs: number; ownEntry: (ref: string) => boolean;
}

export function readFunnel(input: FunnelInput): Funnel {
  const { db, hostDb, sinceMs } = input;
  const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 19);
  const recorded = once(db).query<{ n: number }, [string]>(
    `SELECT COUNT(*) AS n FROM validation_findings WHERE finding_id >= 'cp104:l1:' AND finding_id < 'cp104:l1;' AND detected_at >= ?`).get(since)?.n ?? 0;
  const misled = once(db).query<{ n: number }, [string]>(
    `SELECT COUNT(*) AS n FROM retrieval_feedback WHERE useful_score < 0.1 AND created_at >= ? AND ltrim(COALESCE(feedback_reason, ''), ' -') LIKE 'misled:%'`).get(since)?.n ?? 0;
  const empty: Funnel = { state: 'unknown', written: null, written_by_kind: {}, sent_markers: null, forwarded: null, recorded, misled_ratings: misled,
    forwarded_share_within_7_days: null, examples: { written: [], not_forwarded: [] } };
  if (!hostDb) return { ...empty, reason: 'no host session store in this process' };
  let partial = false;
  // This project's sessions in the window (the plugin records each session it served).
  const sessions = once(db).query<{ id: string; primary_agent: string | null }, [string]>(
    'SELECT id, primary_agent FROM sessions WHERE started_at >= ? ORDER BY started_at').all(since);
  const ids = sessions.map(s => s.id);
  const parent = new Map<string, string | null>();
  try {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const row of once(hostDb).query<{ id: string; parent_id: string | null }, string[]>(
        `SELECT id, parent_id FROM session WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) parent.set(row.id, row.parent_id);
    }
  } catch (error) { return { ...empty, reason: `host session table unreadable: ${error instanceof Error ? error.message : String(error)}` }; }
  const isSm = (agent: string | null) => !!agent && /state[-_]manager/i.test(agent);
  let subagents = sessions.filter(s => parent.get(s.id) && !isSm(s.primary_agent));
  let managers = sessions.filter(s => isSm(s.primary_agent));
  if (subagents.length > FUNNEL_MAX_SUBAGENT_SESSIONS) { subagents = subagents.slice(-FUNNEL_MAX_SUBAGENT_SESSIONS); partial = true; }
  if (managers.length > FUNNEL_MAX_SM_OPENINGS) { managers = managers.slice(-FUNNEL_MAX_SM_OPENINGS); partial = true; }
  if (sessions.some(s => !parent.has(s.id))) partial = true;

  const messageText = (session: string, order: 'first-user' | 'last-assistant'): { text: string; at: number } | null => {
    // CP-stm-120 M4: the opening request is the first user message with text that is not synthetic; a synthetic-only
    // message before it (a SAMS start notice) is not the request.
    const message = once(hostDb).query<{ id: string; time_created: number }, [string]>(order === 'first-user'
      ? `SELECT m.id, m.time_created FROM message m WHERE m.session_id = ? AND json_extract(m.data, '$.role') = 'user'
           AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text'
             AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0)
         ORDER BY m.time_created, m.id LIMIT 1`
      : `SELECT id, time_created FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC, id DESC LIMIT 1`).get(session);
    if (!message) return null;
    // Audit F11/C7: at most FUNNEL_MAX_MESSAGE_BYTES of UTF-8 text per message reach JavaScript. The parts' byte lengths
    // are read first (no text); then only the bytes that fit are read, part by part - last first for a final message,
    // first first for an opening - as a byte span of the stored text. A clipped or skipped part makes the reading partial.
    const fromEnd = order === 'last-assistant';
    const TEXT = `CAST(json_extract(data, '$.text') AS BLOB)`;
    const lengths = once(hostDb).query<{ id: string; n: number | null }, [string]>(
      `SELECT id, length(${TEXT}) AS n FROM part WHERE message_id = ? AND json_extract(data, '$.type') = 'text'
         AND COALESCE(json_extract(data, '$.synthetic'), 0) = 0 ORDER BY id ${fromEnd ? 'DESC' : 'ASC'}`).all(message.id);
    const span = hostDb.prepare<{ b: Uint8Array | null }, [number, number, string]>(`SELECT substr(${TEXT}, ?, ?) AS b FROM part WHERE id = ?`);
    const pieces: string[] = [];
    let remaining = FUNNEL_MAX_MESSAGE_BYTES;
    try {
      for (const part of lengths) {
        const n = part.n ?? 0;
        const room = remaining - (pieces.length ? 1 : 0); // a newline joins parts
        if (room <= 0) { partial = true; break; }
        const take = Math.min(n, room);
        if (take < n) partial = true;
        if (take === 0) { pieces.push(''); continue; }
        const row = span.get(fromEnd ? n - take + 1 : 1, take, part.id);
        let piece = row?.b ? Buffer.from(row.b).toString('utf8') : '';
        // A cut inside a character decodes to replacement characters at the cut edge; drop them.
        if (take < n) piece = fromEnd ? piece.replace(/^\uFFFD+/, '') : piece.replace(/\uFFFD+$/, '');
        pieces.push(piece);
        remaining -= (pieces.length > 1 ? 1 : 0) + Buffer.byteLength(piece, 'utf8');
        if (take < n) break;
      }
    } finally { span.finalize(); }
    let text = (fromEnd ? pieces.reverse() : pieces).join('\n');
    if (Buffer.byteLength(text, 'utf8') > FUNNEL_MAX_MESSAGE_BYTES) { text = clipUtf8(text, FUNNEL_MAX_MESSAGE_BYTES, fromEnd); partial = true; }
    return { text, at: message.time_created };
  };

  const written: FunnelLine[] = [];
  let sentMarkers = 0;
  try {
    for (const session of subagents) {
      const message = messageText(session.id, 'last-assistant');
      if (!message) continue;
      const found = writtenLines(message.text);
      if (found.sent) sentMarkers++;
      for (const line of found.lines) if (input.ownEntry(line.entry)) written.push({ ...line, session: session.id, at: message.at });
    }
  } catch (error) { return { ...empty, reason: `host messages unreadable: ${error instanceof Error ? error.message : String(error)}` }; }
  const forwarded: Array<{ line: string; at: number }> = [];
  let requestsNotFound = 0;
  try {
    for (const session of managers) {
      const message = messageText(session.id, 'first-user');
      // CP-stm-120 M4: a state-manager session whose request cannot be found leaves the forwarded count incomplete.
      if (!message) { requestsNotFound++; partial = true; continue; }
      for (const line of forwardedLines(message.text)) forwarded.push({ line, at: message.at });
    }
  } catch (error) { return { ...empty, reason: `host messages unreadable: ${error instanceof Error ? error.message : String(error)}` }; }

  const relayable = written.filter(line => line.kind !== 'misled');
  const matched = relayable.filter(line => forwarded.some(f => f.line === line.line && f.at >= line.at && f.at - line.at <= FORWARD_WINDOW_MS));
  const byKind: Record<string, number> = {};
  for (const line of written) byKind[line.kind] = (byKind[line.kind] ?? 0) + 1;
  const reason = requestsNotFound
    ? `bounded or incomplete host reads; ${requestsNotFound} state-manager session${requestsNotFound === 1 ? '' : 's'} without a findable request`
    : 'bounded or incomplete host reads';
  return {
    state: partial ? 'partial' : 'complete', ...(partial ? { reason } : {}),
    written: written.length, written_by_kind: byKind, sent_markers: sentMarkers, forwarded: forwarded.length, recorded, misled_ratings: misled,
    forwarded_share_within_7_days: relayable.length ? matched.length / relayable.length : null,
    examples: { written: written.slice(-5).map(l => l.line), not_forwarded: relayable.filter(l => !matched.includes(l)).slice(-5).map(l => l.line) },
  };
}
