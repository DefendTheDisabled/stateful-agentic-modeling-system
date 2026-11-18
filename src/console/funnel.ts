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
type Coverage = 'complete' | 'partial' | 'unknown';
/**
 * CP-104 day-14 §3/§7: what each host-read figure covers, by cause, so a reviewer can tell a counted zero from an
 * unread record. `written` is partial when a session in its population (this project's subagent sessions other than
 * state-manager) went unread; `forwarded` when a state-manager session's opening request did.
 */
export interface FunnelCoverage {
  /** What the counts range over; complete means complete for this population, not every line in the window. */
  population: string;
  host_store: 'read' | 'unavailable' | 'unreadable';
  written: Coverage; forwarded: Coverage;
  /** Records in a figure's population that were not read, by cause; all zero when both figures are complete. */
  unread: {
    subagent_sessions_not_in_host_store: number; subagent_sessions_over_bound: number; final_messages_clipped: number;
    state_manager_sessions_not_in_host_store: number; state_manager_sessions_over_bound: number; opening_messages_clipped: number;
    state_manager_requests_not_found: number;
  };
  /** Outside both populations, or read with nothing to count: neither makes a figure partial. */
  not_affecting_coverage: { top_level_sessions_not_in_host_store: number; subagent_sessions_without_final_message: number };
  bounds: { subagent_sessions: number; state_manager_openings: number; message_bytes: number };
}
export interface Funnel {
  state: 'complete' | 'partial' | 'unknown';
  reason?: string;
  /** Null when its host view is unavailable or cannot preserve the figure's meaning. Partial counts what was read. */
  written: number | null; written_by_kind: Record<string, number>; sent_markers: number | null;
  forwarded: number | null; recorded: number; misled_ratings: number;
  forwarded_share_within_7_days: number | null;
  coverage: FunnelCoverage;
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
 * CP-stm-120 M4, CP-104 day-14 §7: a heading that introduces SAMS check lines in a request. Its text — after an optional
 * Markdown heading mark, an emphasis wrapper (`**…**`, `*…*`, `__…__`, `_…_`, a colon allowed after it) and a section
 * number (`3.`, `6.`) — begins `SAMS check`, and the line is a heading: a Markdown heading, a wholly emphasized line, or a
 * line ending with a colon (`## SAMS check reports`, `**6. SAMS check reports, from the implementer:**`,
 * `SAMS check (forwarded verbatim from my subagent):`). Text after an inner colon and a space is a statement
 * (`SAMS check: none`, `SAMS check: sent to state-manager`); an entry ID's colon is not. A sentence that only mentions
 * SAMS check is not a heading.
 */
export function isForwardHeading(row: string): boolean {
  const number = /^\d+(?:\.\d+)*[.)]?\s+/;
  let text = row.trim();
  const heading = /^#{1,6}\s+/.exec(text);
  if (heading) text = text.slice(heading[0].length).trim();
  // A section number may stand outside the emphasis (`## 3. **SAMS check reports**`) or inside it (`**6. SAMS check …**`).
  text = text.replace(number, '');
  const wrapped = /^(\*\*|__|\*|_)(.+?)\1\s*(:?)$/.exec(text);
  // Unpaired asterisks around the text were always allowed in the colon-ended form.
  text = wrapped ? wrapped[2].trim() + wrapped[3] : text.replace(/^\*+\s*/, '').replace(/\s*\*+$/, '');
  const colon = /:$/.test(text);
  text = text.replace(/\s*:$/, '').replace(number, '');
  return /^SAMS check\b/i.test(text) && !/:\s/.test(text) && Boolean(heading || wrapped || colon);
}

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
    if (isForwardHeading(row)) { under = true; taken = 0; continue; }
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

/** Shared v1 byte-span assembly, including its empty-part and decoded-growth boundary behavior. */
export function readFunnelText<T extends { n: number | null }>(lengths: readonly T[],
  span: (part: T, start: number, take: number) => Uint8Array | null | undefined, fromEnd: boolean): { text: string; clipped: boolean } {
  const pieces: string[] = [];
  let remaining = FUNNEL_MAX_MESSAGE_BYTES;
  let clipped = false;
  for (const part of lengths) {
    const n = part.n ?? 0;
    const room = remaining - (pieces.length ? 1 : 0); // a newline joins parts
    if (room <= 0) { clipped = true; break; }
    const take = Math.min(n, room);
    if (take < n) clipped = true;
    if (take === 0) { pieces.push(''); continue; }
    const bytes = span(part, fromEnd ? n - take + 1 : 1, take);
    let piece = bytes ? Buffer.from(bytes).toString('utf8') : '';
    if (take < n) piece = fromEnd ? piece.replace(/^\uFFFD+/, '') : piece.replace(/\uFFFD+$/, '');
    pieces.push(piece);
    remaining -= (pieces.length > 1 ? 1 : 0) + Buffer.byteLength(piece, 'utf8');
    if (take < n) break;
  }
  let text = (fromEnd ? pieces.reverse() : pieces).join('\n');
  if (Buffer.byteLength(text, 'utf8') > FUNNEL_MAX_MESSAGE_BYTES) { text = clipUtf8(text, FUNNEL_MAX_MESSAGE_BYTES, fromEnd); clipped = true; }
  return { text, clipped };
}

const FUNNEL_POPULATION = "sessions this project recorded as started in the window (an earlier session resumed in it is "
  + "outside); for each, its last assistant message (written) or first request (forwarded) created by the window's end, "
  + 'with its text as stored when read';

export type FunnelMessageText = { text: string; at: number; clipped: boolean } | { unknown: string };
/** Only the console's bounded bulk reads. A native handle must never enter legacy sessionDb consumers. */
export interface FunnelHostReader {
  parents(ids: string[]): Array<{ id: string; parent_id: string | null }>;
  messageText(session: string, order: 'first-user' | 'last-assistant', untilMs: number): FunnelMessageText | null;
}

export interface FunnelInput {
  db: Database; hostDb: Database | null; sinceMs: number; ownEntry: (ref: string) => boolean;
  /** Supplied only by the native host; opened lazily on a console request. */
  funnelHost?: () => FunnelHostReader;
  /** The window's end (the console's evaluation instant); absent, the window is open-ended. */
  untilMs?: number;
}

export function readFunnel(input: FunnelInput): Funnel {
  const { db, hostDb, sinceMs } = input;
  const sqliteAt = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const since = sqliteAt(sinceMs);
  // CP-104 day-14 audit S2: records and messages after the window's end stay out, so a later read of a live host store
  // gives the same session and message choice. The texts are still read as stored when the funnel runs.
  const untilMs = input.untilMs ?? 8.64e15;
  const until = input.untilMs === undefined ? '9999-12-31 23:59:59' : sqliteAt(input.untilMs);
  const recorded = once(db).query<{ n: number }, [string, string]>(
    `SELECT COUNT(*) AS n FROM validation_findings WHERE finding_id >= 'cp104:l1:' AND finding_id < 'cp104:l1;' AND detected_at >= ? AND datetime(detected_at) <= ?`).get(since, until)?.n ?? 0;
  const misled = once(db).query<{ n: number }, [string, string]>(
    `SELECT COUNT(*) AS n FROM retrieval_feedback WHERE useful_score < 0.1 AND created_at >= ? AND datetime(created_at) <= ? AND ltrim(COALESCE(feedback_reason, ''), ' -') LIKE 'misled:%'`).get(since, until)?.n ?? 0;
  const unread: FunnelCoverage['unread'] = {
    subagent_sessions_not_in_host_store: 0, subagent_sessions_over_bound: 0, final_messages_clipped: 0,
    state_manager_sessions_not_in_host_store: 0, state_manager_sessions_over_bound: 0, opening_messages_clipped: 0,
    state_manager_requests_not_found: 0,
  };
  const outside: FunnelCoverage['not_affecting_coverage'] = { top_level_sessions_not_in_host_store: 0, subagent_sessions_without_final_message: 0 };
  const coverage = (host_store: FunnelCoverage['host_store'], written: Coverage, forwarded: Coverage): FunnelCoverage => ({
    population: FUNNEL_POPULATION, host_store, written, forwarded, unread, not_affecting_coverage: outside,
    bounds: { subagent_sessions: FUNNEL_MAX_SUBAGENT_SESSIONS, state_manager_openings: FUNNEL_MAX_SM_OPENINGS, message_bytes: FUNNEL_MAX_MESSAGE_BYTES },
  });
  const unknown = (host: 'unavailable' | 'unreadable', reason: string): Funnel => ({ state: 'unknown', reason, written: null, written_by_kind: {},
    sent_markers: null, forwarded: null, recorded, misled_ratings: misled, forwarded_share_within_7_days: null,
    coverage: coverage(host, 'unknown', 'unknown'), examples: { written: [], not_forwarded: [] } });
  let native: FunnelHostReader | undefined;
  try { native = input.funnelHost?.(); }
  catch (error) { return unknown('unavailable', `host session store unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  if (!hostDb && !native) return unknown('unavailable', 'no host session store in this process');
  const failed = (what: string, error: unknown) => unknown('unreadable', `${what} unreadable: ${error instanceof Error ? error.message : String(error)}`);
  // This project's sessions in the window (the plugin records each session it served), with SAMS's own record of each
  // session's parent; a database without that column leaves an absent session's population unknown (counted as a subagent).
  type SessionRow = { id: string; primary_agent: string | null; parent_session_id: string | null };
  let sessions: SessionRow[];
  let ownParents = true;
  const inWindow = 'started_at >= ? AND datetime(started_at) <= ? ORDER BY started_at';
  try {
    sessions = once(db).query<SessionRow, [string, string]>(`SELECT id, primary_agent, parent_session_id FROM sessions WHERE ${inWindow}`).all(since, until);
  } catch {
    ownParents = false;
    sessions = once(db).query<SessionRow, [string, string]>(`SELECT id, primary_agent, NULL AS parent_session_id FROM sessions WHERE ${inWindow}`).all(since, until);
  }
  const ids = sessions.map(s => s.id);
  const parent = new Map<string, string | null>();
  try {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = native ? native.parents(chunk) : once(hostDb!).query<{ id: string; parent_id: string | null }, string[]>(
        `SELECT id, parent_id FROM session WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const row of rows) parent.set(row.id, row.parent_id);
    }
  } catch (error) { return failed('host session table', error); }
  const isSm = (agent: string | null) => !!agent && /state[-_]manager/i.test(agent);
  // CP-104 day-14 §3: a session this host store lacks (another OpenCode store served it) is unread only for the
  // population SAMS's own record places it in: state-manager → forwarded; a child session → written. A top-level session
  // other than state-manager writes no block and forwards nothing, so its absence leaves both figures complete.
  for (const s of sessions) {
    if (parent.has(s.id)) continue;
    if (isSm(s.primary_agent)) unread.state_manager_sessions_not_in_host_store++;
    else if (!ownParents || s.parent_session_id) unread.subagent_sessions_not_in_host_store++;
    else outside.top_level_sessions_not_in_host_store++;
  }
  let subagents = sessions.filter(s => parent.get(s.id) && !isSm(s.primary_agent));
  let managers = sessions.filter(s => isSm(s.primary_agent) && parent.has(s.id));
  if (subagents.length > FUNNEL_MAX_SUBAGENT_SESSIONS) {
    unread.subagent_sessions_over_bound = subagents.length - FUNNEL_MAX_SUBAGENT_SESSIONS;
    subagents = subagents.slice(-FUNNEL_MAX_SUBAGENT_SESSIONS);
  }
  if (managers.length > FUNNEL_MAX_SM_OPENINGS) {
    unread.state_manager_sessions_over_bound = managers.length - FUNNEL_MAX_SM_OPENINGS;
    managers = managers.slice(-FUNNEL_MAX_SM_OPENINGS);
  }

  const messageText = (session: string, order: 'first-user' | 'last-assistant'): FunnelMessageText | null => {
    if (native) return native.messageText(session, order, untilMs);
    if (!hostDb) throw new Error('no host session store in this process');
    // CP-stm-120 M4: the opening request is the first user message with text that is not synthetic; a synthetic-only
    // message before it (a SAMS start notice) is not the request.
    const message = once(hostDb).query<{ id: string; time_created: number }, [string, number]>(order === 'first-user'
      ? `SELECT m.id, m.time_created FROM message m WHERE m.session_id = ? AND m.time_created <= ? AND json_extract(m.data, '$.role') = 'user'
           AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text'
             AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0)
         ORDER BY m.time_created, m.id LIMIT 1`
      : `SELECT id, time_created FROM message WHERE session_id = ? AND time_created <= ? AND json_extract(data, '$.role') = 'assistant'
         ORDER BY time_created DESC, id DESC LIMIT 1`).get(session, untilMs);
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
    try {
      return { ...readFunnelText(lengths, (part, start, take) => span.get(start, take, part.id)?.b, fromEnd), at: message.time_created };
    } finally { span.finalize(); }
  };

  const written: FunnelLine[] = [];
  const writtenUnknown = new Map<string, number>(), forwardedUnknown = new Map<string, number>();
  let sentMarkers = 0;
  try {
    for (const session of subagents) {
      const message = messageText(session.id, 'last-assistant');
      // Read, with nothing to count: a subagent session that never produced a final message wrote no block.
      if (!message) { outside.subagent_sessions_without_final_message++; continue; }
      if ('unknown' in message) { writtenUnknown.set(message.unknown, (writtenUnknown.get(message.unknown) ?? 0) + 1); continue; }
      if (message.clipped) unread.final_messages_clipped++;
      const found = writtenLines(message.text);
      if (found.sent) sentMarkers++;
      for (const line of found.lines) if (input.ownEntry(line.entry)) written.push({ ...line, session: session.id, at: message.at });
    }
  } catch (error) { return failed('host messages', error); }
  const forwarded: Array<{ line: string; at: number }> = [];
  try {
    for (const session of managers) {
      const message = messageText(session.id, 'first-user');
      // CP-stm-120 M4: a state-manager session whose request cannot be found leaves the forwarded count incomplete.
      if (!message) { unread.state_manager_requests_not_found++; continue; }
      if ('unknown' in message) { forwardedUnknown.set(message.unknown, (forwardedUnknown.get(message.unknown) ?? 0) + 1); continue; }
      if (message.clipped) unread.opening_messages_clipped++;
      for (const line of forwardedLines(message.text)) forwarded.push({ line, at: message.at });
    }
  } catch (error) { return failed('host messages', error); }

  const writtenCoverage: Coverage = writtenUnknown.size ? 'unknown' : unread.subagent_sessions_not_in_host_store || unread.subagent_sessions_over_bound
    || unread.final_messages_clipped ? 'partial' : 'complete';
  const forwardedCoverage: Coverage = forwardedUnknown.size ? 'unknown' : unread.state_manager_sessions_not_in_host_store || unread.state_manager_sessions_over_bound
    || unread.opening_messages_clipped || unread.state_manager_requests_not_found ? 'partial' : 'complete';
  const partial = writtenCoverage === 'partial' || forwardedCoverage === 'partial';
  const unknownFigure = writtenCoverage === 'unknown' || forwardedCoverage === 'unknown';
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const causes = [
    ...[...writtenUnknown].map(([reason, n]) => `written: ${plural(n, 'session')}: ${reason}`),
    ...[...forwardedUnknown].map(([reason, n]) => `forwarded: ${plural(n, 'session')}: ${reason}`),
    unread.subagent_sessions_not_in_host_store && `written: ${plural(unread.subagent_sessions_not_in_host_store, 'subagent session')} not in this host store`,
    unread.subagent_sessions_over_bound && `written: ${plural(unread.subagent_sessions_over_bound, 'subagent session')} beyond the ${FUNNEL_MAX_SUBAGENT_SESSIONS}-session bound`,
    unread.final_messages_clipped && `written: ${plural(unread.final_messages_clipped, 'final message')} clipped to ${FUNNEL_MAX_MESSAGE_BYTES} bytes`,
    unread.state_manager_sessions_not_in_host_store && `forwarded: ${plural(unread.state_manager_sessions_not_in_host_store, 'state-manager session')} not in this host store`,
    unread.state_manager_sessions_over_bound && `forwarded: ${plural(unread.state_manager_sessions_over_bound, 'state-manager session')} beyond the ${FUNNEL_MAX_SM_OPENINGS}-session bound`,
    unread.opening_messages_clipped && `forwarded: ${plural(unread.opening_messages_clipped, 'opening request')} clipped to ${FUNNEL_MAX_MESSAGE_BYTES} bytes`,
    unread.state_manager_requests_not_found && `forwarded: ${plural(unread.state_manager_requests_not_found, 'state-manager session')} without a findable request`,
  ].filter(Boolean);
  const relayable = written.filter(line => line.kind !== 'misled');
  const matched = relayable.filter(line => forwarded.some(f => f.line === line.line && f.at >= line.at && f.at - line.at <= FORWARD_WINDOW_MS));
  const byKind: Record<string, number> = {};
  for (const line of written) byKind[line.kind] = (byKind[line.kind] ?? 0) + 1;
  return {
    state: unknownFigure ? 'unknown' : partial ? 'partial' : 'complete', ...(partial || unknownFigure ? { reason: causes.join('; ') } : {}),
    written: writtenUnknown.size ? null : written.length, written_by_kind: writtenUnknown.size ? {} : byKind,
    sent_markers: writtenUnknown.size ? null : sentMarkers, forwarded: forwardedUnknown.size ? null : forwarded.length, recorded, misled_ratings: misled,
    forwarded_share_within_7_days: !unknownFigure && relayable.length ? matched.length / relayable.length : null,
    coverage: coverage('read', writtenCoverage, forwardedCoverage),
    examples: { written: writtenUnknown.size ? [] : written.slice(-5).map(l => l.line),
      not_forwarded: unknownFigure ? [] : relayable.filter(l => !matched.includes(l)).slice(-5).map(l => l.line) },
  };
}
