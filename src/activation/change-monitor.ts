/**
 * CP-stm-078 §4.4, §5 - the change monitor on a notice host.
 *
 * One list from two queries on the project's own database:
 *  1. Changed held entries: every entry the session holds (a row with `still_in_context = 1`) whose
 *     current revision differs from its held revision (the latest held row's `observed_revision`;
 *     a held row without one is compared by content hash, transitionally). Reported as superseded
 *     by its latest successor, invalidated, or updated. No time prefilter.
 *  2. New or changed critical entries: active foundational or ALWAYS_LOADED entries modified at or
 *     after the selection time of the session's earliest complete start, whose current revision
 *     differs from the revision the session was last told. The telling row is the latest row of
 *     the entry that is held, still saved (`carrier_saved = 1`), or a request-only change notice
 *     (`critical_monitor`/`refresh` with no notice key); a telling row without a revision is
 *     unknown and the entry is reported.
 *
 * An entry appears once; a named successor is not listed separately and is acknowledged with the
 * entry it replaces. The list is ordered oldest change first (`modified_at`, then row ID), capped
 * at five lines and at the notification budget, always at least one line.
 */

import type { Database } from 'bun:sqlite';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import type { ActivationCandidate } from '../types.js';
import { computeContentHash } from '../injection/anti-feedback.js';
import { computeObservedRevision } from '../injection/revision.js';
import { displayEntryId } from '../injection/formatting.js';
import { formatActivationNotification } from './engine.js';
import { meaningfulCriticalChangeSql } from './critical-change.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/** At most this many change lines per notice (§4.4). */
export const CHANGE_NOTICE_MAX_LINES = 5;

export type ChangeKind = 'updated' | 'superseded' | 'invalidated' | 'critical';

interface EntrySnapshot {
  stateEntryId: number;
  entryId: string;
  title: string | null;
  type: string;
  confidence: number;
  compactSummary: string | null;
  content: string;
  epistemicStatus: string;
  invalidAt: string | null;
  version: number;
  modifiedAt: string;
  revision: string;
  contentHash: string;
}

export interface ChangeLine {
  kind: ChangeKind;
  entry: EntrySnapshot;
  /** The latest successor, for `superseded`. */
  successor: EntrySnapshot | null;
  /** Acknowledgement row type: `refresh` for a held-entry change, `critical_monitor` for a critical entry. */
  ackType: 'refresh' | 'critical_monitor';
}

interface EntryRow {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  confidence: number;
  compact_summary: string | null;
  content: string;
  epistemic_status: string;
  invalid_at: string | null;
  version: number;
  modified_at: string;
}

interface HeldRow extends EntryRow {
  held_revision: string | null;
  held_hash: string;
}

const ENTRY_COLUMNS = `se.id, se.entry_id, se.title, se.type, se.confidence, se.compact_summary, se.content,
       se.epistemic_status, se.invalid_at, se.version, se.modified_at`;

/**
 * Release item M (K-10): `revision` and `contentHash` are computed on first read and kept. An
 * unchanged held entry is compared by one of them only, and only listed entries need both.
 */
function snapshot(row: EntryRow): EntrySnapshot {
  let revision: string | undefined;
  let contentHash: string | undefined;
  return {
    stateEntryId: row.id,
    entryId: row.entry_id,
    title: row.title,
    type: row.type,
    confidence: row.confidence,
    compactSummary: row.compact_summary,
    content: row.content,
    epistemicStatus: row.epistemic_status,
    invalidAt: row.invalid_at,
    version: row.version,
    modifiedAt: row.modified_at,
    get revision() { return revision ??= computeObservedRevision(row.content, row.epistemic_status, row.invalid_at); },
    get contentHash() { return contentHash ??= computeContentHash(row.content); },
  };
}

/** Selection time (UTC ms) → stored UTC text form, second precision (SPEC §1.6). */
export function toStoredUtcSecond(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * The current successor: follow `supersedes_id` forward to the terminal entry (one indexed lookup
 * per step, `idx_entries_supersedes`). There is no length cap, so a long lineage never names an
 * intermediate entry as the latest. A cycle — malformed data — means the latest cannot be
 * determined: null, so the entry is reported as invalidated rather than as superseded by a guess.
 */
function findLatestSuccessor(db: Database, stateEntryId: number): EntrySnapshot | null {
  const next = db.prepare<EntryRow, [number]>(
    `SELECT ${ENTRY_COLUMNS} FROM state_entries se WHERE se.supersedes_id = ? ORDER BY se.id DESC LIMIT 1`,
  );
  const seen = new Set<number>([stateEntryId]);
  let current: EntryRow | null = null;
  let cursor = stateEntryId;
  for (;;) {
    const row = next.get(cursor);
    if (!row) break;
    if (seen.has(row.id)) return null;
    seen.add(row.id);
    current = row;
    cursor = row.id;
  }
  return current && isActiveEntryType(current.type) ? snapshot(current) : null;
}

function isNoLongerCurrent(entry: EntrySnapshot): boolean {
  return entry.invalidAt != null
    || entry.epistemicStatus === 'superseded'
    || entry.epistemicStatus === 'eliminated';
}

/**
 * Compute the full, ordered change list for a session. `boundMs` is the selection time of the
 * session's earliest complete start; the critical query is skipped when it is null.
 */
export function computeChangeList(
  db: Database,
  sessionId: string,
  boundMs: number | null,
): ChangeLine[] {
  const lines = new Map<number, ChangeLine>();

  // ── 1. Changed held entries ──
  const heldRows = db.query<HeldRow, [string]>(`
    SELECT ${ENTRY_COLUMNS}, il.observed_revision AS held_revision, il.content_hash AS held_hash
    FROM injection_log il
    JOIN state_entries se ON se.id = il.state_entry_id
    WHERE il.id IN (
      SELECT MAX(id) FROM injection_log
      WHERE session_id = ? AND still_in_context = 1
      GROUP BY state_entry_id
    )
      AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
  `).all(sessionId);

  for (const row of heldRows) {
    if (!isActiveEntryType(row.type)) continue;
    const entry = snapshot(row);
    const changed = row.held_revision != null
      ? row.held_revision !== entry.revision
      : row.held_hash !== entry.contentHash;
    if (!changed) continue;
    let kind: ChangeKind = 'updated';
    let successor: EntrySnapshot | null = null;
    if (isNoLongerCurrent(entry)) {
      successor = findLatestSuccessor(db, entry.stateEntryId);
      kind = successor ? 'superseded' : 'invalidated';
    }
    lines.set(entry.stateEntryId, { kind, entry, successor, ackType: 'refresh' });
  }

  // ── 2. New or changed critical entries ──
  // Keep row presence separate from a legacy NULL revision, in the same snapshot statement.
  // Only a never-told candidate needs a meaningful creation/history witness; maintenance
  // edits already journal per field and qualify exactly like other writers.
  if (boundMs !== null) {
    const criticalRows = db.query<EntryRow & { told_revision: string | null; telling_row_id: number | null }, Record<string, string>>(`
      SELECT ${ENTRY_COLUMNS}, told.observed_revision AS told_revision, told.id AS telling_row_id
      FROM state_entries se
      LEFT JOIN injection_log told ON told.id = (
        SELECT il.id FROM injection_log il
          WHERE il.session_id = $session_id AND il.state_entry_id = se.id
            AND (il.still_in_context = 1
                 OR il.carrier_saved = 1
                 OR (il.injection_type IN ('critical_monitor', 'refresh') AND il.notice_key IS NULL))
          ORDER BY il.id DESC LIMIT 1)
      WHERE (se.foundational = 1 OR se.injection_priority = 'ALWAYS_LOADED')
        AND se.modified_at >= $bound
        AND se.invalid_at IS NULL
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND se.epistemic_status NOT IN ('eliminated', 'superseded')
        AND (told.id IS NOT NULL OR ${meaningfulCriticalChangeSql('se', '$bound')})
    `).all({ $session_id: sessionId, $bound: toStoredUtcSecond(boundMs) });
    for (const row of criticalRows) {
      if (!isActiveEntryType(row.type) || lines.has(row.id)) continue;
      const entry = snapshot(row);
      if (row.told_revision != null && row.told_revision === entry.revision) continue;
      lines.set(entry.stateEntryId, { kind: 'critical', entry, successor: null, ackType: 'critical_monitor' });
    }
  }

  // A named successor is not listed separately; it is acknowledged with the entry it replaces.
  const named = new Set<number>();
  for (const line of lines.values()) {
    if (line.successor) named.add(line.successor.stateEntryId);
  }
  return [...lines.values()]
    .filter(line => !named.has(line.entry.stateEntryId))
    .sort((a, b) => (a.entry.modifiedAt < b.entry.modifiedAt ? -1
      : a.entry.modifiedAt > b.entry.modifiedAt ? 1
        : a.entry.stateEntryId - b.entry.stateEntryId));
}

// ─── Notice body (§5.1) ─────────────────────────────────────

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function renderLine(line: ChangeLine, projectName: string): string[] {
  const id = escapeXml(displayEntryId(line.entry.entryId, projectName));
  const title = escapeXml(line.entry.title || '(untitled)');
  switch (line.kind) {
    case 'updated':
      return [`  - ${id}: ${title} — updated.`];
    case 'superseded':
      return [`  - ${id}: ${title} — superseded by ${escapeXml(displayEntryId(line.successor!.entryId, projectName))}.`];
    case 'invalidated':
      return [`  - ${id}: ${title} — invalidated; no longer current.`];
    case 'critical': {
      const out = [
        `  - ${id}: ${title} — new or changed critical entry (${escapeXml(line.entry.type || 'unknown')}, confidence: ${line.entry.confidence.toFixed(2)}).`,
      ];
      const previewSource = line.entry.compactSummary || line.entry.content;
      if (previewSource) {
        const preview = previewSource.length > 50 ? previewSource.slice(0, 50) + '...' : previewSource;
        out.push(`    Preview: "${escapeXml(preview)}"`);
      }
      return out;
    }
  }
}

const NOTICE_HEADER = 'SAMS: these entries changed. Retrieve the current entry, or the successor named, with sams_get_state.';

/** An opt-in semantic candidate with the entry as read once, before the notice is stored. */
export type SnapshotCandidate = ActivationCandidate & { snapshot: EntrySnapshot };

/**
 * Read each semantic candidate's entry once, when the notice is formed: the preview, the notice
 * key and the acknowledgement all use this read, so an edit made while the notice is being stored
 * is reported later rather than recorded as told (§4.4, "the revisions written are those computed
 * when the list was formed"). Missing, inactive or no-longer-current entries are dropped.
 */
export function snapshotSemanticCandidates(
  db: Database,
  candidates: readonly ActivationCandidate[],
): SnapshotCandidate[] {
  const read = db.prepare<EntryRow, [string]>(`SELECT ${ENTRY_COLUMNS} FROM state_entries se WHERE se.entry_id = ?`);
  const out: SnapshotCandidate[] = [];
  for (const candidate of candidates) {
    const row = read.get(candidate.entry_id);
    if (!row || !isActiveEntryType(row.type)) continue;
    const entry = snapshot(row);
    if (isNoLongerCurrent(entry)) continue;
    out.push({
      ...candidate,
      title: entry.title,
      type: entry.type,
      content: entry.content,
      compact_summary: entry.compactSummary,
      confidence: entry.confidence,
      snapshot: entry,
    });
  }
  return out;
}

export interface ChangeNotice {
  text: string;
  included: ChangeLine[];
  semantic: SnapshotCandidate[];
  tokens: number;
}

/**
 * Format at most one notice: change lines first (≤ five, within the budget, at least one), then,
 * if opt-in semantic candidates exist, a semantic block in today's format in the remaining room.
 * Returns null when there is nothing to report.
 */
export function formatChangeNotice(
  allLines: readonly ChangeLine[],
  semanticCandidates: readonly SnapshotCandidate[],
  projectName: string,
  tokenBudget: number,
  turn?: number,
): ChangeNotice | null {
  const included: ChangeLine[] = [];
  const rendered: string[] = [];
  let tokens = 30; // wrapper overhead, as fillTokenBudget estimates it
  for (const line of allLines) {
    if (included.length >= CHANGE_NOTICE_MAX_LINES) break;
    const lineText = renderLine(line, projectName);
    const lineTokens = estimateTokens(lineText.join('\n'));
    if (tokens + lineTokens > tokenBudget && included.length > 0) break;
    included.push(line);
    rendered.push(...lineText);
    tokens += lineTokens;
  }

  const blocks: string[] = [];
  if (included.length > 0) {
    const more = allLines.length - included.length;
    const body = [
      `<sams:activation kind="changes" entries="${included.length}">`,
      NOTICE_HEADER,
      ...rendered,
      ...(more > 0 ? [`  (${more} more changes follow in a later notice.)`] : []),
      '</sams:activation>',
    ];
    blocks.push(body.join('\n'));
  }

  const semantic: SnapshotCandidate[] = [];
  if (semanticCandidates.length > 0) {
    let semanticTokens = 30; // the semantic block's own wrapper
    for (const candidate of semanticCandidates) {
      const entryText = `  - ${candidate.entry_id}: ${candidate.title || '(untitled)'} (${candidate.type || 'unknown'}, confidence: ${candidate.confidence.toFixed(2)})`;
      let entryTokens = estimateTokens(entryText);
      const previewSource = candidate.compact_summary || candidate.content;
      if (previewSource) {
        const preview = previewSource.length > 50 ? previewSource.slice(0, 50) + '...' : previewSource;
        entryTokens += estimateTokens(`    Preview: "${preview}"`);
      }
      const usedSoFar = (included.length > 0 ? tokens : 0) + semanticTokens;
      if (usedSoFar + entryTokens > tokenBudget && (semantic.length > 0 || included.length > 0)) break;
      semantic.push(candidate);
      semanticTokens += entryTokens;
    }
    if (semantic.length > 0) {
      const topic = semantic[0].title
        ? (semantic[0].title.length > 40 ? semantic[0].title.slice(0, 40) + '...' : semantic[0].title)
        : 'relevant_state';
      blocks.push(formatActivationNotification(semantic, semanticCandidates.length, topic, turn));
      tokens += semanticTokens;
    }
  }

  if (blocks.length === 0) return null;
  return { text: blocks.join('\n'), included, semantic, tokens };
}

/**
 * `changes:<epoch>:<digest>` over the listed entries' IDs, revisions and versions (and any named
 * successors and semantic candidates). The epoch (the latest completed compaction, or 'none')
 * keeps a notice hidden by native compaction from answering for a later identical list.
 */
export function changeNoticeKey(epochId: string, notice: ChangeNotice): string {
  const parts: unknown[] = notice.included.map(line => [
    line.entry.entryId, line.entry.revision, line.entry.version, line.kind,
    line.successor ? [line.successor.entryId, line.successor.revision, line.successor.version] : null,
  ]);
  for (const candidate of notice.semantic) {
    parts.push(['semantic', candidate.snapshot.entryId, candidate.snapshot.revision, candidate.snapshot.version]);
  }
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(JSON.stringify(parts));
  return `changes:${epochId}:${hasher.digest('hex').slice(0, 32)}`;
}

/**
 * Acknowledge a delivered notice: one row per listed entry and named successor, plus one
 * `activation` row per semantic candidate, in a single transaction. Revisions are those computed
 * when the list was formed. `noticeKey` null means a request-only notice under `"allow"`.
 * Notice rows change no retrieval or storage strength.
 * `savedToHistory=false` records keyed pending revisions only; ordinary history reconciliation establishes delivery.
 */
export function acknowledgeChanges(
  db: Database,
  sessionId: string,
  notice: ChangeNotice,
  noticeKey: string | null,
  savedToHistory = true,
): void {
  const saved = noticeKey === null ? null : Number(savedToHistory);
  const insert = db.prepare(`
    INSERT INTO injection_log (
      session_id, state_entry_id, content_hash, injection_type, still_in_context,
      notice_key, observed_revision, carrier_saved
    )
    SELECT ?, se.id, ?, ?, ?, ?, ?, ?
    FROM state_entries se
    WHERE se.id = ? AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
  `);
  // One row per entry per notice: two listed predecessors can name the same latest successor.
  const written = new Set<number>();
  const write = (entry: EntrySnapshot, type: string): void => {
    if (written.has(entry.stateEntryId)) return;
    written.add(entry.stateEntryId);
    insert.run(sessionId, entry.contentHash, type, Number(savedToHistory), noticeKey, entry.revision, saved, entry.stateEntryId);
  };
  db.transaction(() => {
    for (const line of notice.included) write(line.entry, line.ackType);
    for (const line of notice.included) {
      if (line.successor) write(line.successor, 'refresh');
    }
    for (const candidate of notice.semantic) write(candidate.snapshot, 'activation');
  })();
}
