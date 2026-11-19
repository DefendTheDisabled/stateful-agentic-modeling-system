/**
 * Session Access Layer — Background Indexing Pipeline (§3.21, §5.8)
 *
 * Reads messages from OpenCode's session DB, chunks text content,
 * populates BOTH session_content_fts (FTS5) AND vec_session_messages (vec0) in sams.db.
 * Tracks batch progress via `session_embedding_cursor` (and its tie-break companion
 * `session_embedding_cursor_id`) in project_meta.
 * Handles orphan cleanup (sessions deleted from OpenCode).
 *
 * ⚠ FTS5 population works without embedding model — always index keywords
 * ⚠ vec0 population requires embedding model — rows get embedding_status='pending' if unavailable
 * ⚠ Only 'user' and 'assistant' roles are embedded — skip system/tool messages
 * ⚠ Only text parts are indexed — filter by json_extract(part.data, '$.type') = 'text'
 * ⚠ All messages chunked at SESSION_EMBED_CHUNK_SIZE for retrieval optimization (§3.21)
 * ⚠ Content hash uses SHA-256 of normalized chunk text (same pattern as state entry hashing)
 * ⚠ Embedding uses search_document: prefix for indexing (same as state entry embedding)
 * ⚠ Processing order: newest sessions first (reverse chronological)
 */

import { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { createSliceController, createBusyBackoff, type BusyBackoff, type SliceController } from './background-slice.js';
import { beginImmediateOrDefer, isSqliteBusy, tryBeginImmediate, withShortBusyWait } from '../core/short-busy.js';
import {
  SESSION_EMBED_BATCH_SIZE,
  SESSION_EMBED_CHUNK_SIZE,
  SESSION_EMBED_CHUNK_OVERLAP,
  SESSION_CONTENT_PREVIEW_LENGTH,
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_MAX_BATCH_SIZE,
} from '../constants.js';
import { embedDrainBatch, markUnembeddable, type InputRefusal } from '../embedding/drain-batch.js';
import { canStoreInto, storeVector, type VectorAttribution, type VectorMode } from '../embedding/vector-space.js';
import { samsDebug } from '../core/debug.js';
import { inlineRoute, nudgeDrains } from '../write/embedding-route.js';
import { removeSpaceFamilyVectors } from '../embedding/space-families.js';
import { drainSpaceFamilies } from '../lifecycle/space-migration.js';
import {
  admitSession,
  deleteCatalogRow,
  directoryCandidateSql,
  ownSessionIdsJson,
  recordCustody,
  SESSION_DIRECTORY_SQL,
  type Admission,
  type HostSessionFacts,
  type SessionOwnership,
} from './session-directory.js';

// ─── Row interfaces for OpenCode queries ───────────────────────

/** Raw message row with extracted fields from OpenCode DB */
interface RawMessageRow {
  message_id: string;
  session_id: string;
  role: string;
  /** CP-stm-078 §4.9: 1 when the record carries OpenCode's stored-notice marker. */
  is_notice: number;
  time_created: number;
}

/** Raw part row from OpenCode DB */
interface RawPartRow {
  part_data: string;
}

type IndexableRole = 'user' | 'assistant';

type NormalizedIndexMode = 'insert-ignore' | 'replace-if-changed';

interface MessageIndexCache {
  sessionMessageIndices: Map<string, Map<string, number>>;
}

interface IndexedMessageRow {
  id: number;
  chunk_index: number;
  role: string;
  content_hash: string;
  embedding_status: string;
}

interface DesiredChunk {
  chunkIndex: number;
  text: string;
  contentHash: string;
  contentPreview: string;
}

interface IndexStateAnalysis {
  existingRows: IndexedMessageRow[];
  contentMatches: boolean;
  ftsConsistent: boolean;
  vecConsistent: boolean;
  fullyConsistent: boolean;
}

interface NormalizedIndexResult {
  ftsIndexed: number;
  embeddedQueued: boolean;
  changed: boolean;
  rowIds: number[];
  /** CP-stm-094 E: the admission refused the write; nothing was written. */
  refused?: Admission;
}

// ─── Content Hashing ───────────────────────────────────────────

/**
 * Normalize text for hashing — same pattern as normalizeForHashing in anti-feedback.ts.
 * Collapses whitespace, trims lines, removes timestamps.
 */
function normalizeForChunkHashing(content: string): string {
  return content
    .replace(/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/g, '')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compute SHA-256 hash of normalized content.
 * Uses Bun.CryptoHasher for consistency with the write pipeline.
 */
function computeChunkHash(text: string): string {
  const normalized = normalizeForChunkHashing(text);
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(normalized);
  return hasher.digest('hex');
}

// ─── Token Estimation ──────────────────────────────────────────

/**
 * Estimate token count from character count.
 * Rough approximation: 1 token ≈ 4 characters.
 * The embedding model has an 8192 token context window — chunks should never exceed this.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ─── Chunking ──────────────────────────────────────────────────

/**
 * Chunk a message's text content for indexing (§3.21).
 *
 * All messages are chunked at SESSION_EMBED_CHUNK_SIZE (512 tokens) for
 * retrieval optimization — focused embeddings score higher than diluted
 * whole-message embeddings.
 *
 * Algorithm:
 * 1. Estimate tokens (chars / 4)
 * 2. If text <= SESSION_EMBED_CHUNK_SIZE tokens → return [text] (single chunk)
 * 3. Else: split at paragraph boundaries first (\n\n), then sentence boundaries
 * 4. Build chunks up to target size, with SESSION_EMBED_CHUNK_OVERLAP tokens overlap
 * 5. Never split mid-word
 *
 * @param text - Full text content of the message
 * @returns Array of text chunks
 */
export function chunkMessage(text: string): string[] {
  if (!text || text.trim().length === 0) return [];

  const totalTokens = estimateTokens(text);
  if (totalTokens <= SESSION_EMBED_CHUNK_SIZE) {
    return [text];
  }

  // Split into segments at paragraph boundaries first
  const paragraphs = text.split(/\n\n+/);
  const segments: string[] = [];

  for (const para of paragraphs) {
    const paraTokens = estimateTokens(para);
    if (paraTokens <= SESSION_EMBED_CHUNK_SIZE) {
      segments.push(para);
    } else {
      // Further split large paragraphs at sentence boundaries
      const sentences = splitSentences(para);
      segments.push(...sentences);
    }
  }

  // Build chunks from segments with overlap
  const targetChars = SESSION_EMBED_CHUNK_SIZE * 4; // Convert tokens to chars
  const overlapChars = SESSION_EMBED_CHUNK_OVERLAP * 4;
  const chunks: string[] = [];
  let currentChunk: string[] = [];
  let currentChars = 0;

  for (const segment of segments) {
    const segmentChars = segment.length;

    if (currentChars + segmentChars > targetChars && currentChunk.length > 0) {
      // Flush current chunk
      chunks.push(currentChunk.join('\n\n'));

      // Carry over tail segments for overlap
      const overlapSegments: string[] = [];
      let overlapAcc = 0;
      for (let i = currentChunk.length - 1; i >= 0; i--) {
        if (overlapAcc + currentChunk[i].length > overlapChars) break;
        overlapSegments.unshift(currentChunk[i]);
        overlapAcc += currentChunk[i].length;
      }

      currentChunk = [...overlapSegments];
      currentChars = overlapAcc;
    }

    currentChunk.push(segment);
    currentChars += segmentChars;
  }

  // Flush remaining
  if (currentChunk.length > 0) {
    const lastChunk = currentChunk.join('\n\n');
    if (lastChunk.trim().length > 0) {
      chunks.push(lastChunk);
    }
  }

  return chunks.length > 0 ? chunks : [text];
}

/**
 * Split text at sentence boundaries (. ! ?) without splitting mid-word.
 * Preserves sentence-ending punctuation with the preceding sentence.
 */
function splitSentences(text: string): string[] {
  // Match sentence-ending punctuation followed by whitespace or end-of-string
  const parts = text.split(/(?<=[.!?])\s+/);
  return parts.filter(p => p.trim().length > 0);
}

// ─── Content Preview ───────────────────────────────────────────

/**
 * Generate content_preview: first 200 chars of chunk, truncated at word boundary (§5.8).
 * Markdown formatting is preserved (not stripped).
 *
 * @param chunkText - The chunk text to generate a preview from
 * @returns Preview string of at most SESSION_CONTENT_PREVIEW_LENGTH characters
 */
export function generateContentPreview(chunkText: string): string {
  if (!chunkText) return '';
  if (chunkText.length <= SESSION_CONTENT_PREVIEW_LENGTH) return chunkText;

  // Truncate at word boundary
  const truncated = chunkText.substring(0, SESSION_CONTENT_PREVIEW_LENGTH);
  const lastSpace = truncated.lastIndexOf(' ');

  if (lastSpace > SESSION_CONTENT_PREVIEW_LENGTH * 0.5) {
    return truncated.substring(0, lastSpace) + '...';
  }

  return truncated + '...';
}

// ─── Shared Session Message Indexing Helpers ───────────────────

function toIndexableRole(role: string | null | undefined): IndexableRole | null {
  return role === 'user' || role === 'assistant' ? role : null;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * CP-stm-086 D1/D2: the statements behind the per-message index operations shared by real
 * time and the batch catch-up. Exported so the R2 plan test plans exactly
 * these texts: no key-based statement on `session_content_fts` (FTS5 cannot index its
 * UNINDEXED `session_id`/`message_id` columns, so a key lookup scans the whole table), parts
 * pinned to OpenCode's `part(message_id, id)` index, and positions read from OpenCode's
 * covering `message(session_id, time_created, id)` index without reading message JSON.
 */
export const SESSION_INDEX_SQL = Object.freeze({
  /**
   * One message's head: PK lookup. `octet_length(data)` is answered from the record header
   * without loading the JSON (CP-stm-086 audit round: user rows carry `summary.diffs` and
   * reach 146 MB).
   */
  messageHead: `SELECT session_id, time_created, octet_length(data) AS data_bytes FROM message WHERE id = ?`,
  /**
   * Role and stored-notice marker, extracted in SQL: the row's JSON never enters JS. The two
   * extractions share one parse of the row (SQLite's JSON cache). The notice test is
   * `notice-marker.ts`'s SQL form; `isStoredNotice` also requires role `user`.
   */
  messageRoleNotice: `
    SELECT json_extract(data, '$.role') AS role,
           json_extract(data, '$.notice') IS NOT NULL AS has_notice
    FROM message
    WHERE id = ?`,
  /**
   * Position of one message: how many messages of its session sort before it by
   * `time_created, id`. A range count on the covering index; grows with the session's length.
   */
  messagePosition: `
    SELECT COUNT(*) AS n
    FROM message
    WHERE session_id = ? AND (time_created, id) < (?, ?)`,
  /** A session's messages in position order, from the covering index (no JSON). */
  sessionMessageOrder: `
    SELECT id
    FROM message
    WHERE session_id = ?
    ORDER BY time_created ASC, id ASC`,
  /**
   * Text parts of one message. `+p.session_id` keeps the planner off `part_session_idx`,
   * which `opencode.db` (no `sqlite_stat1`) otherwise picks, walking the whole session.
   */
  textPartsBatch: `
    SELECT p.data AS part_data
    FROM part p
    WHERE p.message_id = ?
      AND +p.session_id = ?
      AND json_extract(p.data, '$.type') = 'text'
      AND COALESCE(json_extract(p.data, '$.text'), '') <> ''
    ORDER BY p.time_created ASC, p.id ASC`,
  textPartsRoleAwareAssistant: `
    SELECT p.data AS part_data
    FROM part p
    WHERE p.message_id = ?
      AND +p.session_id = ?
      AND json_extract(p.data, '$.type') = 'text'
      AND COALESCE(json_extract(p.data, '$.text'), '') <> ''
      AND json_extract(p.data, '$.time.end') IS NOT NULL
    ORDER BY p.time_created ASC, p.id ASC`,
  /** A message's index rows, by the embeddings table's unique key index. */
  embeddingsForMessage: `
    SELECT id, chunk_index, role, content_hash, embedding_status
    FROM session_message_embeddings
    WHERE session_id = ? AND message_index = ?
    ORDER BY chunk_index ASC`,
  /** Whether a position holds index rows (V1 skip before reading), by the same key index. */
  embeddingsExistForMessage: `SELECT 1 AS ok FROM session_message_embeddings WHERE session_id = ? AND message_index = ? LIMIT 1`,
  embeddingsDeleteForMessage: `DELETE FROM session_message_embeddings WHERE session_id = ? AND message_index = ?`,
  embeddingInsertIgnore: `
    INSERT OR IGNORE INTO session_message_embeddings
      (session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  embeddingIdForChunk: `SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ? AND chunk_index = ?`,
  /** FTS row at one rowid (point lookup). */
  ftsRowById: `SELECT content, session_id, message_id, chunk_index FROM session_content_fts WHERE rowid = ?`,
  ftsDeleteById: `DELETE FROM session_content_fts WHERE rowid = ?`,
  ftsInsert: `
    INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
    VALUES (?, ?, ?, ?, ?)`,
  /**
   * Vector presence by sqlite-vec 0.1.9's rowids shadow table (one row per stored vector,
   * deleted with it): an integer-key point lookup, not a vec0 read of ~1.5 MB per id
   * (CP-stm-086 audit round). Pinned against the installed sqlite-vec by a test.
   */
  vecPresentById: `SELECT rowid FROM vec_session_messages_rowids WHERE rowid = ?`,
  /** Fallback presence check through the vec0 table itself, when the shadow table is absent. */
  vecRowById: `SELECT rowid FROM vec_session_messages WHERE rowid = ?`,
  vecDeleteById: `DELETE FROM vec_session_messages WHERE rowid = ?`,
});

/** A message row larger than this is "oversized": its JSON read is timed and reported. */
export const OVERSIZED_MESSAGE_BYTES = 1_048_576;

/** One read of an oversized message's role and marker (`oversized_reads` in the run summary). */
export interface OversizedMessageRead {
  message_id: string;
  bytes: number;
  ms: number;
}

export type OversizedReadObserver = (read: OversizedMessageRead) => void;

const vecRowidsShadowPresent = new WeakMap<Database, true>();

/**
 * CP-stm-108: whether the legacy nomic sessions table exists. It is gone once the sessions
 * consumer's legacy family is purged (finalisation, `space-switch.ts` `purge_retained`); the
 * active family's coverage is then tracked by its own triggers and the coverage log, so legacy
 * deletes become no-ops and legacy presence is no consistency criterion (cf. files/indexer.ts).
 * Read each call: a purge can drop the table under a live connection.
 */
const legacySessionTablePresent = (samsDb: Database): boolean =>
  samsDb.query<{ ok: number }, []>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'vec_session_messages'`
  ).get() !== null;

/**
 * Whether `vec_session_messages` holds a vector at `id`. Reads the rowids shadow table when it
 * exists (cached per connection once found), else falls back to the vec0 lookup. Throws as
 * the underlying query does; callers treat an unreadable table as inconsistent, not empty.
 */
export function sessionVectorPresent(samsDb: Database, id: number): boolean {
  let shadow = vecRowidsShadowPresent.has(samsDb);
  if (!shadow) {
    shadow = samsDb.query<{ ok: number }, []>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'vec_session_messages_rowids'`
    ).get() !== null;
    if (shadow) vecRowidsShadowPresent.set(samsDb, true);
  }
  const sql = shadow ? SESSION_INDEX_SQL.vecPresentById : SESSION_INDEX_SQL.vecRowById;
  return samsDb.query<{ rowid: number }, [number]>(sql).get(id) !== null;
}

/**
 * CP-stm-086 D2: `message_index` is the message's 0-based position among ALL of its session's
 * messages, ordered `time_created ASC, id ASC`, read from OpenCode's covering index without
 * parsing JSON. This equals the historical position among user/assistant messages exactly
 * while every `message` row is `user` or `assistant`: OpenCode's message union has only those
 * two roles (`packages/schema/src/v1/session.ts`), and none other was found in ~45k sampled
 * rows (CP-stm-086 E14). Stored notices count, as before, so positions stay aligned with
 * `session_read`. The batch path builds one map per session per batch (`cache`); real time
 * uses a range count (`resolveMessagePosition`).
 */
function resolveSessionMessageIndex(
  sessionDb: Database,
  sessionId: string,
  messageId: string,
  cache?: MessageIndexCache,
): number {
  let indexMap = cache?.sessionMessageIndices.get(sessionId);
  if (!indexMap) {
    indexMap = new Map<string, number>();
    const sessionMsgs = sessionDb.query<{ id: string }, [string]>(SESSION_INDEX_SQL.sessionMessageOrder)
      .all(sessionId);

    sessionMsgs.forEach((row, idx) => {
      indexMap!.set(row.id, idx);
    });
    cache?.sessionMessageIndices.set(sessionId, indexMap);
  }
  return indexMap.get(messageId) ?? 0;
}

/**
 * CP-stm-086 D2: position of one message by a range count on the covering index — the same
 * number `resolveSessionMessageIndex` maps it to, without materializing the session's order.
 */
function resolveMessagePosition(
  sessionDb: Database,
  sessionId: string,
  messageId: string,
  timeCreated: number,
): number {
  return sessionDb.query<{ n: number }, [string, number, string]>(SESSION_INDEX_SQL.messagePosition)
    .get(sessionId, timeCreated, messageId)?.n ?? 0;
}

interface IndexableMessageInfo {
  role: IndexableRole;
  sessionId: string;
  timeCreated: number;
}

/**
 * Role and position inputs of a message whose text is indexed, or null. CP-stm-078 §4.9: a
 * stored notice (`notice` marker, any producer, either kind) is never indexed as conversation,
 * so it has no indexable role. It still counts in message positions, so the positions of other
 * messages are unchanged and stay aligned with `session_read`, which shows notices.
 */
function getIndexableMessageInfo(sessionDb: Database, messageId: string): IndexableMessageInfo | null {
  const head = readMessageHead(sessionDb, messageId);
  if (!head) return null;
  const message = classifyMessageHead(head, readMessageRoleNotice(sessionDb, messageId, head, (read) => {
    samsDebug.info('session-embeddings', 'Real-time read of an oversized message row', { ...read });
  }));
  return message.kind === 'indexable' ? message.info : null;
}

/**
 * One message as the batch sees it, read by primary key. `other_role` counts toward D2's
 * premise (every row user or assistant; audit C4). `skip` is a stored notice or unreadable
 * JSON: consumed, never indexed, keeps its place in positions.
 */
type BatchMessage =
  | { kind: 'missing' }
  | { kind: 'skip'; sessionId: string }
  | { kind: 'other_role'; sessionId: string; role: string }
  | { kind: 'indexable'; sessionId: string; info: IndexableMessageInfo };

/** A message's head: cheap, read fresh wherever a message is used (audit S1). */
interface MessageHead {
  session_id: string;
  time_created: number;
  data_bytes: number | null;
}

/**
 * A message's role and stored-notice marker (CP-stm-086 audit round). Immutable for a message
 * id, so a read made before a slice took the write lock can be used inside it. `malformed`:
 * the JSON does not parse (consumed, never indexed, as before).
 */
type MessageRoleNotice =
  | { kind: 'read'; role: unknown; hasNotice: boolean }
  | { kind: 'malformed' }
  | { kind: 'missing' };

function readMessageHead(sessionDb: Database, messageId: string): MessageHead | null {
  return sessionDb.query<MessageHead, [string]>(SESSION_INDEX_SQL.messageHead).get(messageId);
}

function isOversized(head: MessageHead): boolean {
  return (head.data_bytes ?? 0) > OVERSIZED_MESSAGE_BYTES;
}

/**
 * Role and marker by `json_extract` in SQL; the row's JSON never enters JS. Before this fix
 * the whole row was read and parsed in JS: 1.1-1.7 s per oversized row and 3.8-4.2 s for a
 * 146 MB one (CP v0.6 content pass). The SQL read still loads the row - about 2.6 s uncached
 * for the largest - so its cost is bounded only by the row's size until stage B's reader
 * Worker (D17); an oversized read is timed and reported to `onOversized`.
 */
function readMessageRoleNotice(
  sessionDb: Database,
  messageId: string,
  head: MessageHead,
  onOversized?: OversizedReadObserver,
): MessageRoleNotice {
  const oversized = isOversized(head);
  const t0 = oversized ? performance.now() : 0;
  let result: MessageRoleNotice;
  try {
    const row = sessionDb.query<{ role: unknown; has_notice: number }, [string]>(SESSION_INDEX_SQL.messageRoleNotice)
      .get(messageId);
    result = row ? { kind: 'read', role: row.role, hasNotice: row.has_notice === 1 } : { kind: 'missing' };
  } catch {
    // SQLite raises "malformed JSON" where JSON.parse threw before.
    result = { kind: 'malformed' };
  }
  if (oversized) {
    onOversized?.({ message_id: messageId, bytes: head.data_bytes ?? 0, ms: Math.round((performance.now() - t0) * 10) / 10 });
  }
  return result;
}

function classifyMessageHead(head: MessageHead, roleNotice: MessageRoleNotice): BatchMessage {
  if (roleNotice.kind === 'missing') return { kind: 'missing' };
  if (roleNotice.kind === 'malformed') return { kind: 'skip', sessionId: head.session_id };
  // CP-stm-078 §4.9 / `isStoredNotice`: a user-role record carrying a non-null `notice`.
  if (roleNotice.role === 'user' && roleNotice.hasNotice) return { kind: 'skip', sessionId: head.session_id };
  const role = toIndexableRole(typeof roleNotice.role === 'string' ? roleNotice.role : null);
  if (!role) return { kind: 'other_role', sessionId: head.session_id, role: String(roleNotice.role) };
  return {
    kind: 'indexable',
    sessionId: head.session_id,
    info: { role, sessionId: head.session_id, timeCreated: head.time_created },
  };
}

/** Retained v1 indexing reads its own host facts; the shared admission rule never opens host history. */
function admitLegacySession(samsDb: Database, sessionDb: Database, sessionId: string, ownership: SessionOwnership): Admission {
  const row = ownership.sourceKey
    ? sessionDb.query<HostSessionFacts, [string]>(SESSION_DIRECTORY_SQL).get(sessionId)
    : null;
  return admitSession(samsDb, sessionId, ownership, row);
}

/**
 * CP-stm-094 E: a session's admission, re-read inside each slice (audit S1: membership is
 * re-checked after every yield) and cached for the slice only. Replaces the repository-id
 * membership test: the session's directory and this database's certificate decide.
 */
function admissionFor(
  samsDb: Database,
  sessionDb: Database,
  sessionId: string,
  ownership: SessionOwnership,
  cache: Map<string, Admission>,
): Admission {
  let admission = cache.get(sessionId);
  if (admission === undefined) {
    admission = admitLegacySession(samsDb, sessionDb, sessionId, ownership);
    cache.set(sessionId, admission);
  }
  return admission;
}

/** After a committed-to-be text write: record custody once, then treat the session as established. */
function custodyWritten(
  samsDb: Database,
  sessionId: string,
  ownership: SessionOwnership,
  cache: Map<string, Admission>,
): void {
  const admission = cache.get(sessionId);
  if (!admission?.ok || !ownership.sourceKey) return;
  recordCustody(samsDb, sessionId, admission, ownership.sourceKey);
  cache.set(sessionId, { ok: true, established: true, key: admission.key, certify: false, retag: false });
}

/** Count of a refused admission, by kind (run diagnostics). */
function countRefusal(result: { skipped: number; withheld: number; refused: number }, admission: Admission): void {
  if (admission.ok) return;
  if (admission.reason === 'gone') result.skipped++;
  else if (admission.reason === 'contradictory') result.refused++;
  else result.withheld++;
}

/**
 * Extract durable text from OpenCode's DB. Batch mode intentionally preserves
 * historical behavior by reading all non-empty text parts for user/assistant
 * rows, including older assistant rows without `time.end`. Role-aware mode is
 * used by real time: user text does not require `time.end`,
 * while assistant text must be complete.
 */
function getMessageTextParts(
  sessionDb: Database,
  sessionId: string,
  messageId: string,
  role: IndexableRole,
  mode: 'batch' | 'role-aware',
): string[] {
  // CP-stm-086 D2: both texts pin the read to part(message_id, id).
  const sql = mode === 'role-aware' && role === 'assistant'
    ? SESSION_INDEX_SQL.textPartsRoleAwareAssistant
    : SESSION_INDEX_SQL.textPartsBatch;

  const rows = sessionDb.query<RawPartRow, [string, string]>(sql).all(messageId, sessionId);

  const textParts: string[] = [];
  for (const row of rows) {
    try {
      const partData = JSON.parse(row.part_data);
      if (partData.type === 'text' && isNonEmptyText(partData.text)) {
        textParts.push(partData.text);
      }
    } catch {
      // Skip malformed part data.
    }
  }
  return textParts;
}

function buildDesiredChunks(fullText: string): DesiredChunk[] {
  return chunkMessage(fullText).map((text, idx) => ({
    chunkIndex: idx,
    text,
    contentHash: computeChunkHash(text),
    contentPreview: generateContentPreview(text),
  }));
}

function analyzeIndexState(
  samsDb: Database,
  sessionId: string,
  messageIndex: number,
  role: IndexableRole,
  desiredChunks: DesiredChunk[],
  vecAvailable: boolean,
): IndexStateAnalysis {
  const existingRows = samsDb.query<IndexedMessageRow, [string, number]>(SESSION_INDEX_SQL.embeddingsForMessage)
    .all(sessionId, messageIndex);

  let contentMatches = existingRows.length === desiredChunks.length && desiredChunks.length > 0;
  if (contentMatches) {
    for (let i = 0; i < desiredChunks.length; i++) {
      const row = existingRows[i];
      const desired = desiredChunks[i];
      if (
        row.chunk_index !== desired.chunkIndex
        || row.role !== role
        || row.content_hash !== desired.contentHash
      ) {
        contentMatches = false;
        break;
      }
    }
  }

  // CP-stm-086 D1: FTS consistency is checked at each embeddings row id only. The former
  // key COUNT over (session_id, message_id) — UNINDEXED FTS5 columns, so a whole-table scan
  // per message — found nothing the row-id checks missed (CP-stm-086 E9/E13); the only keyed
  // extra rows in live databases belong to other projects (E11).
  let ftsConsistent = contentMatches;
  if (ftsConsistent) {
    for (let i = 0; ftsConsistent && i < desiredChunks.length; i++) {
      const row = existingRows[i];
      const desired = desiredChunks[i];
      const ftsRow = samsDb.query<{ content: string; session_id: string; message_id: number; chunk_index: number }, [number]>(
        SESSION_INDEX_SQL.ftsRowById
      ).get(row.id);
      if (
        !ftsRow
        || ftsRow.session_id !== sessionId
        || ftsRow.message_id !== messageIndex
        || ftsRow.chunk_index !== desired.chunkIndex
        || ftsRow.content !== desired.text
      ) {
        ftsConsistent = false;
      }
    }
  }

  let vecConsistent = true;
  // CP-stm-108: after the legacy family's purge there is no legacy vector to be consistent with.
  // Treating its absence as inconsistent would replace every row each pass, deleting the active
  // family's vectors with it.
  if (vecAvailable && contentMatches && legacySessionTablePresent(samsDb)) {
    for (const row of existingRows) {
      if (row.embedding_status !== 'complete') continue;
      try {
        // CP-stm-086 audit round: presence from the rowids shadow table, not a vec0 read.
        if (!sessionVectorPresent(samsDb, row.id)) {
          vecConsistent = false;
          break;
        }
      } catch {
        vecConsistent = false;
        break;
      }
    }
  }

  return {
    existingRows,
    contentMatches,
    ftsConsistent,
    vecConsistent,
    fullyConsistent: contentMatches && ftsConsistent && vecConsistent,
  };
}

/**
 * Write the FTS row at `rowid`, replacing whatever occupies that row id (CP-stm-086 D1).
 * On a schema without AUTOINCREMENT a reused embeddings id can land on an orphan FTS row
 * that another session left behind; an insert that kept it would bind this chunk's metadata
 * to foreign text.
 */
export function insertFtsRow(
  samsDb: Database,
  rowid: number,
  sessionId: string,
  messageIndex: number,
  chunkIndex: number,
  content: string,
): void {
  const prior = samsDb.query<{ content: string }, [number]>(SESSION_INDEX_SQL.ftsRowById).get(rowid);
  if (!prior || prior.content !== content) {
    // FTS5 cannot carry triggers. Content-only repairs have to withdraw provenance here,
    // before new text is installed, even if the metadata's content_hash already matched.
    samsDb.query("DELETE FROM vector_provenance WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?").run(rowid);
    samsDb.query("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?").run(rowid);
  }
  samsDb.query<void, [number]>(SESSION_INDEX_SQL.ftsDeleteById).run(rowid);
  samsDb.query<void, [number, string, number, number, string]>(SESSION_INDEX_SQL.ftsInsert)
    .run(rowid, sessionId, messageIndex, chunkIndex, content);
}

function deleteVecRow(samsDb: Database, rowid: number, vecAvailable: boolean): void {
  // CP-063 §13.1a (I): the attribution goes with the vector it describes, and it goes even
  // when vec0 is unavailable. The caller's intent is "this rowid's vector is gone"; a row left
  // behind would be inherited by whatever vector a later re-index writes at the same rowid.
  // Attribution lives in an ORDINARY table, so this is reachable with the extension absent —
  // which is exactly the case where the early return below would otherwise strand it.
  samsDb.query("DELETE FROM vector_provenance WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?").run(rowid);
  removeSpaceFamilyVectors(samsDb, 'sessions', [rowid]); // CP-stm-108: every per-space sessions family present
  if (!vecAvailable || !legacySessionTablePresent(samsDb)) return; // CP-stm-108: purged legacy family
  samsDb.query<void, [number]>(SESSION_INDEX_SQL.vecDeleteById).run(rowid);
}

export function indexNormalizedSessionMessage(options: {
  samsDb: Database;
  sessionId: string;
  messageIndex: number;
  role: IndexableRole;
  fullText: string;
  embeddingProvider: EmbeddingProvider | null;
  vecAvailable: boolean;
  mode: NormalizedIndexMode;
  manageTransaction?: boolean;
  /**
   * CP-stm-094 E2/E3.4: admission checked inside the write transaction, and the certificate or
   * source retag it earned written with the text (only when text is written).
   */
  custody?: { admit: () => Admission; sourceKey: string };
}): NormalizedIndexResult {
  const {
    samsDb,
    sessionId,
    messageIndex,
    role,
    fullText,
    embeddingProvider,
    vecAvailable,
    mode,
    manageTransaction = true,
    custody,
  } = options;

  const desiredChunks = buildDesiredChunks(fullText);
  if (desiredChunks.length === 0) {
    return { ftsIndexed: 0, embeddedQueued: false, changed: false, rowIds: [] };
  }

  const runBody = (): NormalizedIndexResult => {
    let admission: Admission | null = null;
    if (custody) {
      admission = custody.admit();
      if (!admission.ok) return { ftsIndexed: 0, embeddedQueued: false, changed: false, rowIds: [], refused: admission };
    }
    const result = writeBody();
    if (admission?.ok && custody && (result.changed || result.ftsIndexed > 0)) {
      recordCustody(samsDb, sessionId, admission, custody.sourceKey);
    }
    return result;
  };

  const writeBody = (): NormalizedIndexResult => {
    const analysis = analyzeIndexState(samsDb, sessionId, messageIndex, role, desiredChunks, vecAvailable);
    if (analysis.fullyConsistent) {
      return {
        ftsIndexed: 0,
        embeddedQueued: analysis.existingRows.some(r => r.embedding_status === 'pending'),
        changed: false,
        rowIds: analysis.existingRows.map(r => r.id),
      };
    }

    const embeddingStatus = embeddingProvider && vecAvailable ? 'pending' : 'skipped';
    let ftsIndexed = 0;

    // Batch compatibility: preserve INSERT OR IGNORE semantics for changed existing
    // metadata. We may repair FTS parity when metadata hashes already match, but we
    // do not destructively replace historical batch rows.
    if (mode === 'insert-ignore' && analysis.existingRows.length > 0 && !analysis.contentMatches) {
      return { ftsIndexed: 0, embeddedQueued: false, changed: false, rowIds: analysis.existingRows.map(r => r.id) };
    }

    if (mode === 'insert-ignore' && analysis.existingRows.length > 0 && analysis.contentMatches) {
      const rowIds = analysis.existingRows.map(r => r.id);

      // Repair rowid/content parity at each existing row id. CP-stm-086 D1: no key select
      // for "stale" FTS rows under the same (session, message_index) — that was a full scan
      // of the FTS table per message, and live databases hold no own-project keyed extras.
      for (let i = 0; i < desiredChunks.length; i++) {
        const row = analysis.existingRows[i];
        const desired = desiredChunks[i];
        const ftsRow = samsDb.query<{ session_id: string; message_id: number; chunk_index: number; content: string }, [number]>(
          SESSION_INDEX_SQL.ftsRowById
        ).get(row.id);
        if (
          !ftsRow
          || ftsRow.session_id !== sessionId
          || ftsRow.message_id !== messageIndex
          || ftsRow.chunk_index !== desired.chunkIndex
          || ftsRow.content !== desired.text
        ) {
          insertFtsRow(samsDb, row.id, sessionId, messageIndex, desired.chunkIndex, desired.text);
          ftsIndexed++;
        }
      }
      const embeddedQueued = rowIds.some(id => samsDb.query<{ embedding_status: string }, [number]>(
        'SELECT embedding_status FROM session_message_embeddings WHERE id = ?',
      ).get(id)?.embedding_status === 'pending');
      return { ftsIndexed, embeddedQueued, changed: ftsIndexed > 0, rowIds };
    }

    if (mode !== 'insert-ignore') {
      // Replace changed/inconsistent content atomically. CP-stm-086 D1: the FTS rows,
      // vectors and attribution go by the existing embeddings ids, never by a key scan.
      const rowids = analysis.existingRows.map(r => r.id);
      for (const rowid of rowids) {
        deleteVecRow(samsDb, rowid, vecAvailable);
        samsDb.query<void, [number]>(SESSION_INDEX_SQL.ftsDeleteById).run(rowid);
      }
      samsDb.query<void, [string, number]>(SESSION_INDEX_SQL.embeddingsDeleteForMessage)
        .run(sessionId, messageIndex);
    }

    const rowIds: number[] = [];
    for (const desired of desiredChunks) {
      const inserted = samsDb.query<void, [string, number, number, string, string, string, string]>(
        SESSION_INDEX_SQL.embeddingInsertIgnore
      ).run(
        sessionId,
        messageIndex,
        desired.chunkIndex,
        role,
        desired.contentHash,
        desired.contentPreview,
        embeddingStatus,
      ).changes > 0;

      const embRow = samsDb.query<{ id: number }, [string, number, number]>(SESSION_INDEX_SQL.embeddingIdForChunk)
        .get(sessionId, messageIndex, desired.chunkIndex);
      if (!embRow) continue;

      rowIds.push(embRow.id);
      if (inserted) {
        // CP-stm-086 D1: a fresh row id may be a reused one (no AUTOINCREMENT) that still
        // carries an orphan's FTS row, vector or attribution. Clear all three, then write.
        deleteVecRow(samsDb, embRow.id, vecAvailable);
        insertFtsRow(samsDb, embRow.id, sessionId, messageIndex, desired.chunkIndex, desired.text);
        ftsIndexed++;
      } else {
        // Defensive: the row pre-existed (not reachable from the branches above). Repair
        // its FTS parity at the row id rather than trusting whatever is there.
        const ftsRow = samsDb.query<{ content: string; session_id: string; message_id: number; chunk_index: number }, [number]>(
          SESSION_INDEX_SQL.ftsRowById
        ).get(embRow.id);
        if (
          !ftsRow
          || ftsRow.session_id !== sessionId
          || ftsRow.message_id !== messageIndex
          || ftsRow.chunk_index !== desired.chunkIndex
          || ftsRow.content !== desired.text
        ) {
          insertFtsRow(samsDb, embRow.id, sessionId, messageIndex, desired.chunkIndex, desired.text);
          ftsIndexed++;
        }
      }
    }

    return {
      ftsIndexed,
      embeddedQueued: embeddingStatus === 'pending' && rowIds.length > 0,
      changed: rowIds.length > 0,
      rowIds,
    };
  };

  if (!manageTransaction) return runBody();

  // CP-stm-086 audit S2: a short wait for the write lock, never 5 s on OpenCode's thread.
  // Throws SqliteBusyDeferral; the real-time caller retries later (indexSessionPart).
  beginImmediateOrDefer(samsDb);
  try {
    const result = runBody();
    samsDb.exec('COMMIT');
    return result;
  } catch (err) {
    samsDb.exec('ROLLBACK');
    throw err;
  }
}

// ─── Batch Processing Pipeline ─────────────────────────────────

// ─── Batch cursor (CP-stm-086 recheck N4) ──────────────────────

/** Integer `time_created` of the last message the batch path consumed. */
export const SESSION_EMBEDDING_CURSOR_KEY = 'session_embedding_cursor';
/**
 * Tie-break companion: `{"t": <time>, "id": <message id>}` of that same message. Valid only
 * while `t` equals the integer key, so a writer that updates the integer alone (older code)
 * cannot leave a stale id behind.
 */
export const SESSION_EMBEDDING_CURSOR_ID_KEY = 'session_embedding_cursor_id';

export interface SessionBatchCursor {
  time: number;
  /** '' sorts before every message id, so a cursor without its id resumes AT its time, not after. */
  id: string;
}

/**
 * Read the batch cursor. The companion `{"t","id"}` carries the exact `time_created` (which
 * OpenCode imports can make fractional - GPT audit) and is honored while the integer key is
 * `floor(t)` or `floor(t) - 1` (audit C1: a split group is written one millisecond back, see
 * `writeSessionBatchCursor`). Any other integer means another writer (an older build) moved
 * it: resume AT that integer time, re-reading its millisecond (idempotent).
 */
export function readSessionBatchCursor(samsDb: Database): SessionBatchCursor {
  const timeRow = samsDb.query<{ value: string }, [string]>(
    `SELECT value FROM project_meta WHERE key = ?`
  ).get(SESSION_EMBEDDING_CURSOR_KEY);
  const parsedTime = timeRow ? parseInt(timeRow.value, 10) : 0;
  const time = Number.isFinite(parsedTime) ? parsedTime : 0;

  const idRow = samsDb.query<{ value: string }, [string]>(
    `SELECT value FROM project_meta WHERE key = ?`
  ).get(SESSION_EMBEDDING_CURSOR_ID_KEY);
  if (idRow) {
    try {
      const parsed = JSON.parse(idRow.value) as { t?: unknown; id?: unknown };
      if (
        typeof parsed.t === 'number' && Number.isFinite(parsed.t) && typeof parsed.id === 'string'
        && (time === Math.floor(parsed.t) || time === Math.floor(parsed.t) - 1)
      ) {
        return { time: parsed.t, id: parsed.id };
      }
    } catch { /* invalid companion = absent */ }
  }
  return { time, id: '' };
}

/**
 * Write both cursor keys. The integer key stays a plain integer string: 19d18de and earlier
 * read it with `parseInt` and query `time_created > cursor`. When the batch may have stopped
 * inside a same-millisecond group (`groupMayContinue`), the integer is written as `t - 1`, so
 * an older build re-reads that group (harmless under insert-ignore) instead of skipping its
 * rest (audit C1). The companion keeps the exact position for this build: the time unrounded,
 * because a fractional `time_created` rounded down would sort the cursor before its own
 * message and refetch it forever (GPT audit).
 */
function writeSessionBatchCursor(samsDb: Database, cursor: SessionBatchCursor, groupMayContinue: boolean): void {
  const upsert = samsDb.query<void, [string, string]>(`
    INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
  `);
  const whole = Math.floor(cursor.time);
  upsert.run(SESSION_EMBEDDING_CURSOR_KEY, String(groupMayContinue ? whole - 1 : whole));
  upsert.run(SESSION_EMBEDDING_CURSOR_ID_KEY, JSON.stringify({ t: cursor.time, id: cursor.id }));
}

/**
 * Batch catch-up candidates after the cursor, by `(time_created, id)`. Index-only: the
 * covering `message(session_id, time_created, id)` index serves the range, so the fetch never
 * reads message JSON; the role and notice marker are read per consumed message by primary key.
 * Its cost is one index seek per project session plus a sort (audit S1: ~10 ms warm, up to
 * ~94 ms cold at ~3k sessions), nearly independent of LIMIT - so the background run fetches
 * one large page and works through it across slices.
 */
/**
 * CP-stm-094 E3.3: candidates are messages of sessions whose directory matches a current or
 * recorded own path (a superset by the SQL expression, validated per session in the slice) OR
 * that this database already certified as its own - bound ONCE per page as two JSON arrays, never
 * per-chunk placeholders. Both arms are applied before the cursor order and LIMIT.
 */
function batchCandidatesSql(platform: 'win32' | 'posix'): string {
  return `
  SELECT m.id AS message_id, m.session_id, m.time_created
  FROM message m
  WHERE (m.time_created, m.id) > (?, ?)
    AND m.session_id IN (
      SELECT s.id FROM session s WHERE ${directoryCandidateSql('s.directory', platform)} IN (SELECT value FROM json_each(?))
      UNION
      SELECT value FROM json_each(?)
    )
  ORDER BY m.time_created ASC, m.id ASC
  LIMIT ?`;
}

export const SESSION_BATCH_SQL = Object.freeze({
  candidates: batchCandidatesSql('win32'),
  candidatesPosix: batchCandidatesSql('posix'),
  sessionDirectory: SESSION_DIRECTORY_SQL,
});

export interface SessionBatchCandidate {
  message_id: string;
  session_id: string;
  time_created: number;
}

/**
 * A fetched page of batch candidates (audit S1). The run works through it across slices; only
 * the candidate ids and times survive a yield - each candidate is re-read by primary key, and
 * positions and project membership are read fresh, inside the transaction that indexes it (A6).
 */
export interface SessionBatchPage {
  readonly candidates: ReadonlyArray<SessionBatchCandidate>;
  /** Index of the next candidate to examine. */
  next: number;
  /** The fetch returned `limit` rows, so the last time's group may continue past the page. */
  readonly full: boolean;
  /** Time the candidate fetch took, ms. */
  readonly fetchMs: number;
  /**
   * An oversized candidate's role and marker, read before a slice took the write lock
   * (audit round). Immutable for the id; kept across a busy retry so it is read once.
   */
  prepared?: { messageId: string; roleNotice: MessageRoleNotice };
}

export function fetchSessionBatchPage(options: {
  sessionDb: Database;
  samsDb: Database;
  ownership: SessionOwnership;
  limit: number;
}): SessionBatchPage {
  const cursor = readSessionBatchCursor(options.samsDb);
  const t0 = performance.now();
  const directories = JSON.stringify(options.ownership.candidateDirectoryValues());
  const ownIds = ownSessionIdsJson(options.samsDb);
  const candidates = options.sessionDb
    .query<SessionBatchCandidate, [number, string, string, string, number]>(batchCandidatesSql(options.ownership.platform))
    .all(cursor.time, cursor.id, directories, ownIds, options.limit);
  return { candidates, next: 0, full: candidates.length >= options.limit, fetchMs: performance.now() - t0 };
}

export interface SessionBatchSliceResult {
  /** Messages whose text was indexed (or found already indexed). */
  processed: number;
  /** FTS rows written. */
  ftsIndexed: number;
  /** Candidates fetched after the cursor (indexSessionBatchSync only; the run counts pages). */
  fetched: number;
  /** Candidates consumed (the cursor moved past them). */
  consumed: number;
  /** Consumed messages whose role is neither user nor assistant (audit C4; D2's premise). */
  otherRoles: number;
  /** Consumed candidates gone when re-read (audit S1). */
  skipped: number;
  /**
   * CP-stm-094 E: consumed candidates whose session is not admitted here (another directory,
   * another claimant's tenure, ambiguous evidence, unsupported directory, or no known source).
   */
  withheld: number;
  /** CP-stm-094 E3.4: contradictory foreign content for an established own session, refused. */
  refused: number;
  /**
   * Consumed candidates whose position already holds index rows: skipped without reading the
   * message row or its parts (Fresh v0.6 review V1).
   */
  alreadyIndexed: number;
  /** The write lock stayed busy: nothing was done, the page is unchanged (audit S2). */
  busy: boolean;
  /**
   * CP-stm-094 audit M-E1: the slice stopped at a candidate whose admission needs tenure
   * evidence that could not be read. The cursor stays before it (nothing is consumed past an
   * undecidable session), so the catch-up resumes there once the evidence is readable.
   */
  evidenceUnavailable?: boolean;
}

/** Index rows exist at (session, position): one probe of the embeddings table's unique key. */
function messageHasIndexRows(samsDb: Database, sessionId: string, messageIndex: number): boolean {
  return samsDb.query<{ ok: number }, [string, number]>(SESSION_INDEX_SQL.embeddingsExistForMessage)
    .get(sessionId, messageIndex) !== null;
}

/**
 * Work through a fetched page in ONE write transaction: from `page.next`, re-read each
 * candidate by primary key (it still exists, and its session is still in this project), index
 * it (insert-ignore), and stop once the slice budget is spent (after at least one candidate).
 * Advance the cursor past the candidates consumed here only, and commit.
 *
 * - Freshness (GPT recheck A6, audit S1): positions and membership are read inside this
 *   transaction; nothing read before a yield is reused.
 * - Tie safety (recheck N4, audit C1): the cursor is `(time_created, id)`; a stop inside a
 *   same-millisecond group writes the integer key one millisecond back for older builds.
 * - `shortBusyWait` (audit S2): take the lock with a short wait; when busy, return `busy` and
 *   leave the page unchanged so the caller can retry it later.
 */
export function indexSessionPageSync(options: {
  sessionDb: Database;
  samsDb: Database;
  embeddingProvider: EmbeddingProvider | null;
  vecAvailable?: boolean;
  /** CP-stm-094 E: this project's session ownership (start directory, source, tenure). */
  ownership: SessionOwnership;
  page: SessionBatchPage;
  slicer?: SliceController;
  shortBusyWait?: boolean;
  /** Each oversized message read (audit round; the run's `oversized_reads`). */
  onOversizedRead?: OversizedReadObserver;
}): SessionBatchSliceResult {
  const { sessionDb, samsDb, embeddingProvider, page, slicer, ownership, onOversizedRead } = options;
  const vecAvailable = options.vecAvailable ?? false;
  const result: SessionBatchSliceResult = {
    processed: 0, ftsIndexed: 0, fetched: 0, consumed: 0, otherRoles: 0, skipped: 0, withheld: 0, refused: 0,
    alreadyIndexed: 0, busy: false,
  };
  if (page.next >= page.candidates.length) return result;

  // Audit round (CP v0.6 content pass): an oversized row's JSON read takes up to seconds. Make
  // it before this slice takes the SAMS write lock, so no other window's write waits on it,
  // and let it be the slice's first candidate (a later one ends the slice before it). Not for
  // a message already indexed: the loop skips that one without reading it (V1).
  const first = page.candidates[page.next];
  if (page.prepared?.messageId !== first.message_id) {
    const head = readMessageHead(sessionDb, first.message_id);
    if (
      head && isOversized(head)
      && admitLegacySession(samsDb, sessionDb, head.session_id, ownership).ok
      && !messageHasIndexRows(samsDb, head.session_id, resolveMessagePosition(sessionDb, head.session_id, first.message_id, head.time_created))
    ) {
      page.prepared = { messageId: first.message_id, roleNotice: readMessageRoleNotice(sessionDb, first.message_id, head, onOversizedRead) };
    }
  }

  if (options.shortBusyWait) {
    if (!tryBeginImmediate(samsDb)) {
      result.busy = true;
      return result;
    }
  } else {
    samsDb.exec('BEGIN IMMEDIATE');
  }

  const startNext = page.next;
  const indexCache: MessageIndexCache = { sessionMessageIndices: new Map() };
  const membership = new Map<string, Admission>();
  let last: SessionBatchCandidate | null = null;
  try {
    while (page.next < page.candidates.length) {
      const candidate = page.candidates[page.next];
      // The head (existence, session, size) and the position are always read fresh, without the
      // message JSON; only the role/marker read of an oversized row may come from before the lock.
      const head = readMessageHead(sessionDb, candidate.message_id);
      // CP-stm-094 E: admission (directory, tenure, certificate), read inside this transaction.
      const admission = head !== null ? admissionFor(samsDb, sessionDb, head.session_id, ownership, membership) : null;
      if (admission && !admission.ok && admission.detail === 'evidence_unavailable') {
        // Audit M-E1: undecidable now, not foreign - stop BEFORE consuming it.
        result.evidenceUnavailable = true;
        break;
      }
      const ours = admission?.ok === true;
      const messageIndex = ours
        ? resolveSessionMessageIndex(sessionDb, head!.session_id, candidate.message_id, indexCache)
        : -1;
      // V1 (Fresh v0.6 review): a position that already holds index rows is skipped before the
      // message row or its parts are read. Insert-ignore did nothing more for it than repair FTS
      // parity when the content hashes match (rows with different content returned early), and
      // real time writes FTS too. Wrong existing rows are an accepted v1 residual, repaired by a
      // targeted operator action (CP-stm-086 v0.8.1 section 8.1), not by any in-window check.
      const indexed = ours && messageHasIndexRows(samsDb, head!.session_id, messageIndex);
      let roleNotice: MessageRoleNotice | null = null;
      if (ours && !indexed) {
        if (page.prepared?.messageId === candidate.message_id) {
          roleNotice = page.prepared.roleNotice;
        } else if (isOversized(head!) && result.consumed > 0) {
          break; // the next slice reads it before taking the lock
        } else {
          roleNotice = readMessageRoleNotice(sessionDb, candidate.message_id, head!, onOversizedRead);
        }
      }
      page.next++;
      // CP-040 audit fix: the cursor moves past every examined candidate, textless ones too.
      last = candidate;
      result.consumed++;

      if (!ours) {
        // Gone (audit S1), or its session is not admitted here (CP-stm-094 E).
        if (admission) countRefusal(result, admission);
        else result.skipped++;
        if (slicer?.shouldYield()) break;
        continue;
      }
      if (indexed) {
        result.alreadyIndexed++;
        if (slicer?.shouldYield()) break;
        continue;
      }
      const message = classifyMessageHead(head!, roleNotice!);
      if (message.kind === 'missing') {
        result.skipped++;
      } else if (message.kind === 'other_role') {
        result.otherRoles++;
      } else if (message.kind === 'indexable') {
        const { role } = message.info;
        // Batch extraction intentionally preserves historical behavior: all non-empty text
        // parts are indexable, including older assistant rows whose text lacks `time.end`.
        const textParts = getMessageTextParts(sessionDb, message.sessionId, candidate.message_id, role, 'batch');
        // CP-stm-086 D3: trimmed like real time.
        const fullText = textParts.join('\n').trim();
        if (fullText.length > 0) {
          const written = indexNormalizedSessionMessage({
            samsDb,
            sessionId: message.sessionId,
            messageIndex,
            role,
            fullText,
            embeddingProvider,
            vecAvailable,
            mode: 'insert-ignore',
            manageTransaction: false,
          });
          // CP-stm-094 E2: a real text write records the certificate/source with it.
          if (written.changed || written.ftsIndexed > 0) custodyWritten(samsDb, message.sessionId, ownership, membership);
          result.ftsIndexed += written.ftsIndexed;
          result.processed++;
        }
      }
      // CP-stm-078 4.9: a stored notice ('skip') is not conversation; it keeps its place.

      if (slicer?.shouldYield()) break;
    }

    if (last) {
      const following = page.candidates[page.next];
      const groupMayContinue = following ? following.time_created === last.time_created : page.full;
      writeSessionBatchCursor(samsDb, { time: last.time_created, id: last.message_id }, groupMayContinue);
    }
    samsDb.exec('COMMIT');
  } catch (txErr) {
    try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
    page.next = startNext;
    throw txErr;
  }
  return result;
}

/**
 * One batch of the catch-up, synchronously, in ONE write transaction: fetch up to `batchSize`
 * candidates after the `(time_created, id)` cursor and work through them with
 * `indexSessionPageSync` (with a `slicer`, the transaction ends once the slice budget is
 * spent). The direct-call form used by `processSessionBatch`; the background run fetches a
 * larger page once and works through it across slices (audit S1).
 */
export function indexSessionBatchSync(options: {
  sessionDb: Database;
  samsDb: Database;
  embeddingProvider: EmbeddingProvider | null;
  vecAvailable?: boolean;
  /** CP-stm-094 E: required; without it nothing is indexed (no unscoped indexing). */
  ownership?: SessionOwnership | null;
  batchSize?: number;
  slicer?: SliceController;
  shortBusyWait?: boolean;
}): SessionBatchSliceResult {
  const empty: SessionBatchSliceResult = {
    processed: 0, ftsIndexed: 0, fetched: 0, consumed: 0, otherRoles: 0, skipped: 0, withheld: 0, refused: 0,
    alreadyIndexed: 0, busy: false,
  };
  if (!options.ownership) {
    samsDebug.warn('session-embeddings', 'indexSessionBatchSync called without session ownership - refusing to index unscoped');
    return empty;
  }
  // Audit M-E1: expected tenure evidence that cannot be read defers the catch-up (cursor unchanged).
  if (options.ownership.evidence().federation === 'error') return { ...empty, evidenceUnavailable: true };
  const page = fetchSessionBatchPage({
    sessionDb: options.sessionDb,
    samsDb: options.samsDb,
    ownership: options.ownership,
    limit: options.batchSize ?? SESSION_EMBED_BATCH_SIZE,
  });
  if (page.candidates.length === 0) return empty;
  const result = indexSessionPageSync({
    sessionDb: options.sessionDb,
    samsDb: options.samsDb,
    embeddingProvider: options.embeddingProvider,
    vecAvailable: options.vecAvailable,
    ownership: options.ownership,
    page,
    slicer: options.slicer,
    shortBusyWait: options.shortBusyWait,
  });
  result.fetched = page.candidates.length;
  return result;
}

/**
 * Process a batch of session messages for indexing (§3.21).
 *
 * Pipeline:
 * 1. Read the last-processed cursor from project_meta
 * 2. Query unprocessed messages from OpenCode DB (newest first)
 * 3. For each message: extract text from parts, chunk, compute hash
 * 4. Insert into session_message_embeddings (metadata row)
 * 5. Insert into session_content_fts (FTS5 keyword index)
 * 6. If embedding provider available: generate embeddings, insert into vec_session_messages
 * 7. Update session_embedding_cursor in project_meta
 *
 * FTS5 population works without embedding model.
 * vec0 population requires embedding model — rows get embedding_status='pending' if model unavailable.
 *
 * @returns Statistics about what was processed
 */
export async function processSessionBatch(options: {
  sessionDb: Database;
  samsDb: Database;
  embeddingProvider: EmbeddingProvider | null;
  batchSize?: number;
  vecAvailable?: boolean;
  /**
   * CP-stm-094 E: this project's session ownership. Required: without it nothing is indexed
   * (replaces the repository-id scope of CP-040/GPT HIGH #5).
   */
  ownership?: SessionOwnership | null;
}): Promise<{ processed: number; embedded: number; ftsIndexed: number; fetched: number }> {
  const {
    sessionDb,
    samsDb,
    embeddingProvider,
    batchSize = SESSION_EMBED_BATCH_SIZE,
    vecAvailable = false,
  } = options;

  // CP-040 audit fix: Defense-in-depth — reject explicit null projectId.
  // Callers should guard before calling, but this prevents silent unscoped indexing
  // if a future caller forgets the guard.
  if (!options.ownership) {
    samsDebug.warn('session-embeddings', 'processSessionBatch called without session ownership — refusing to index unscoped');
    return { processed: 0, embedded: 0, ftsIndexed: 0, fetched: 0 };
  }

  let processed = 0;
  let embedded = 0;
  let ftsIndexed = 0;

  try {
    // CP-stm-086: fetch, index and cursor in one synchronous transaction (see
    // indexSessionBatchSync); the background run calls the same core in time-bounded slices.
    const slice = indexSessionBatchSync({
      sessionDb,
      samsDb,
      embeddingProvider,
      vecAvailable,
      ownership: options.ownership,
      batchSize,
    });
    processed = slice.processed;
    ftsIndexed = slice.ftsIndexed;
    const fetched = slice.fetched;
    if (fetched === 0) return { processed: 0, embedded: 0, ftsIndexed: 0, fetched: 0 };

    // Step 6: Generate embeddings outside transaction (async, potentially slow)
    // ⚠ Embedding MUST be done outside transaction to avoid holding write lock (HM-02-001 pattern)
    // CP-025: Batched embedding — claims rows per-chunk to limit crash blast radius
    // CP-stm-108: a non-nomic active family is embedded through its own space; nomic's drain catches nomic up.
    if (embeddingProvider && vecAvailable && !inlineRoute(samsDb, 'sessions', null).legacy) {
      const drained = await drainSpaceFamilies(samsDb, embeddingProvider, { owner: `session-index:${process.pid}`,
        consumers: ['sessions'], onlyActive: true, maxCalls: Math.ceil((batchSize * 5) / 32) });
      nudgeDrains(samsDb);
      return { processed, embedded: drained.embedded, ftsIndexed, fetched };
    }
    if (embeddingProvider && vecAvailable) {
      const admission = canStoreInto(samsDb, 'vec_session_messages', embeddingProvider.embeddingMode ?? 'gpu');
      if (!admission.allowed) {
        samsDebug.info('session-embeddings', 'Session embedding batch not claimed', { reason: admission.reason });
        return { processed, embedded, ftsIndexed, fetched };
      }
      const pendingLimit = batchSize * 5;
      const slicer = createSliceController();

      // Process in chunks, claiming one batch at a time to limit blast radius on crash
      let totalEmbedded = 0;
      while (totalEmbedded < pendingLimit) {
        const chunkSize = Math.min(EMBEDDING_BATCH_SIZE, pendingLimit - totalEmbedded);

        // Claim next chunk atomically
        // CP-stm-094 E3.4: only rows of sessions this database admitted as its own.
        const claimed = samsDb.prepare(`
          UPDATE session_message_embeddings SET embedding_status = 'in_progress'
          WHERE id IN (
            SELECT id FROM session_message_embeddings
            WHERE embedding_status = 'pending'
              AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL)
            ORDER BY id
            LIMIT ?
          )
          RETURNING id
        `).all(chunkSize) as Array<{ id: number }>;

        if (claimed.length === 0) break;  // No more pending rows

        // Fetch content for claimed rows
        const rowsWithContent: Array<{ id: number; content: string }> = [];
        for (const row of claimed) {
          const ftsContent = samsDb.query<{ content: string }, [number]>(
            `SELECT content FROM session_content_fts WHERE rowid = ?`
          ).get(row.id);
          if (ftsContent) {
            rowsWithContent.push({ id: row.id, content: ftsContent.content });
          }
        }

        // Reset any claimed rows without FTS content (CP-stm-086 D10: only our own claim).
        // Opus recheck M1: one statement for the set, not one wait per row.
        const chunkContentIds = new Set(rowsWithContent.map(r => r.id));
        releaseRemainingClaims(samsDb, claimed.filter(row => !chunkContentIds.has(row.id)), 0);

        if (rowsWithContent.length === 0) break;

        // Batch embed
        const texts = rowsWithContent.map(r => r.content);
        // Keep each vector's producing attribution across calls/reconnects, never the
        // provider's mutable current connection sampled after the await.
        // CP-stm-111 v0.5.1: over-long inputs refused before inference; a model failure is retried item by item.
        const { vectors: batchEmbeddings, attributions, refused, serviceFailure } =
          await embedDrainBatch(embeddingProvider, texts);

        // A service failure after item-by-item vectors or refusals writes those, then stops (below).
        if (serviceFailure && !refused.some(Boolean) && batchEmbeddings.every(vector => vector === null)) {
          // Service condition — release the claims, stop processing more chunks (CP-106 recovery)
          releaseRemainingClaims(samsDb, rowsWithContent, 0);
          break;
        }

        // CP-stm-086 D10 + recheck N3: content-bound writes, committed and yielded in slices.
        const written = await writeSessionVectorResults(
          samsDb, rowsWithContent, batchEmbeddings, attributions, slicer, undefined,
          embeddingProvider.embeddingMode ?? 'gpu', embeddingProvider.dimensions, embeddingProvider.modelId, refused,
        );
        totalEmbedded += written.embedded;
        // Refused non-null vectors go back to pending too. Reclaiming them in this
        // loop without progress would spin forever (the provider need not return null).
        if (!written.ok || written.embedded === 0 || serviceFailure) break;
      }

      embedded = totalEmbedded;
    }

    return { processed, embedded, ftsIndexed, fetched };
  } catch (err) {
    samsDebug.warn('session-embeddings', 'processSessionBatch failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { processed, embedded, ftsIndexed, fetched: 0 };
  }
}

// ─── Real-Time Event-Driven Indexing ───────────────────────────

/**
 * Part event payload shape from OpenCode Bus `message.part.updated` event.
 * The event carries the full part object as written to the DB.
 */
export interface PartEventPayload {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;          // "text", "tool", "reasoning", "step-start", "step-finish", etc.
  text?: string;         // Present for type === "text"
  time?: {
    start?: number;
    end?: number;        // Assistant completion marker; user text may not carry it.
  };
  [key: string]: unknown; // Other fields (state, etc.)
}

/**
 * Index a single text part from an OpenCode Bus event.
 *
 * Called in real-time as text parts are written. User text may be indexable
 * without `time.end`; assistant text requires `time.end` to avoid partial stream indexing.
 * Reads the authoritative full message content from OpenCode's DB.
 * Inserts into session_message_embeddings + session_content_fts synchronously (~1ms per chunk).
 * Queues vec0 embedding asynchronously (fire-and-forget).
 *
 * ⚠ The OpenCode SQLite DB is the immutable source of truth. The event payload
 *   carries the exact data written to the DB (event fires via Database.effect()
 *   after sync write). ICM never modifies the DB — only the in-memory array.
 * ⚠ Assistant text parts fire message.part.updated at least twice: creation
 *   (text="", no time.end) and completion (full text, time.end set). User prompt
 *   text in v1.17.11 is written complete and may never receive time.end.
 * ⚠ Must be idempotent — unchanged content hashes no-op.
 *
 * @param samsDb - SAMS database for FTS5/embeddings writes
 * @param sessionDb - OpenCode session DB (readonly) for message_index resolution
 * @param part - The completed text part from the event payload
 * @param embeddingProvider - Embedding provider for vec0 (null = FTS5 only)
 * @param vecAvailable - Whether vec0 extension is loaded
 * @returns Number of FTS5 chunks indexed (0 if skipped/duplicate)
 */
export async function indexSessionPart(options: {
  samsDb: Database;
  sessionDb: Database;
  part: PartEventPayload;
  embeddingProvider: EmbeddingProvider | null;
  vecAvailable: boolean;
  /** Internal: retries already made after a busy write lock (audit S2). */
  busyAttempt?: number;
  /**
   * CP-stm-094 E: this project's session ownership. Required: the write is admitted (and its
   * certificate/source recorded) inside its own transaction; without it nothing is indexed.
   */
  ownership?: SessionOwnership | null;
  /**
   * GPT recheck F08: the owning hook's fail-closed gate (project ownership, pipeline,
   * disposal), re-evaluated before a delayed busy retry touches either database. The hooks
   * pass `createRealtimeIndexGate(...)`; without it (direct callers) retries are ungated.
   */
  eligible?: () => boolean;
}): Promise<number> {
  const { samsDb, sessionDb, part, embeddingProvider, vecAvailable } = options;

  // Guard only on text + non-empty event text. Role-specific completion
  // semantics are determined from OpenCode's durable message row below:
  // assistant text is streamed and requires time.end; user prompt text is
  // written synchronously and may legitimately have no time.end.
  if (part.type !== 'text' || !isNonEmptyText(part.text)) {
    return 0;
  }
  const ownership = options.ownership;
  if (!ownership?.sourceKey) {
    samsDebug.debug('session-embeddings', 'Real-time index skipped: no session ownership/source', { sessionId: part.sessionID });
    return 0;
  }

  let ftsIndexed = 0;

  try {
    const info = getIndexableMessageInfo(sessionDb, part.messageID);
    if (!info) return 0;
    const role = info.role;

    if (role === 'assistant' && !part.time?.end) {
      return 0;
    }

    // Query ALL relevant text parts for this message from OpenCode's DB (not
    // just the triggering payload). The event is a low-latency trigger; the DB
    // is the source of truth for multi-part user/assistant text.
    const textParts = getMessageTextParts(sessionDb, part.sessionID, part.messageID, role, 'role-aware');
    const fullText = textParts.join('\n').trim();
    if (fullText.length === 0) return 0;

    // CP-stm-086 D2: a range count on OpenCode's covering index, not a JSON walk of the session.
    const messageIndex = resolveMessagePosition(sessionDb, part.sessionID, part.messageID, info.timeCreated);

    const indexed = indexNormalizedSessionMessage({
      samsDb,
      sessionId: part.sessionID,
      messageIndex,
      role,
      fullText,
      embeddingProvider,
      vecAvailable,
      mode: 'replace-if-changed',
      // CP-stm-094 E2/E3.4: admitted, and its certificate/source written, in the text transaction.
      custody: {
        admit: () => admitLegacySession(samsDb, sessionDb, part.sessionID, ownership),
        sourceKey: ownership.sourceKey,
      },
    });
    if (indexed.refused) {
      samsDebug.debug('session-embeddings', 'Real-time index refused by session admission', {
        sessionId: part.sessionID, reason: indexed.refused.ok ? null : indexed.refused.reason,
      });
      return 0;
    }
    ftsIndexed = indexed.ftsIndexed;

    // Async vec0 embedding (fire-and-forget, outside transaction per HM-02-001). CP-stm-086 B2:
    // the drain waits for the mutex if another drain holds it, then claims this message's own
    // rows while they are pending (including rows an earlier, failed drain of this message
    // left pending), re-checking the hook's gate after the wait.
    if (embeddingProvider && vecAvailable && indexed.embeddedQueued && !inlineRoute(samsDb, 'sessions', null).legacy) {
      // CP-stm-108: this message's own rows into the non-nomic active family only; nomic's drain catches nomic up.
      drainSpaceFamilies(samsDb, embeddingProvider, { owner: `session-index:${process.pid}`, consumers: ['sessions'],
        onlyActive: true, rowIds: indexed.rowIds }).then(() => nudgeDrains(samsDb)).catch((err) => {
        samsDebug.warn('session-embeddings', 'Async space-family embedding failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } else if (embeddingProvider && vecAvailable && indexed.embeddedQueued) {
      // Don't await — fire and forget
      embedPendingChunks(samsDb, embeddingProvider, indexed.rowIds.length, undefined, {
        rowIds: indexed.rowIds,
        eligible: options.eligible,
      }).catch((err) => {
        samsDebug.warn('session-embeddings', 'Async embedding failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    if (ftsIndexed > 0) {
      samsDebug.debug('session-embeddings', 'Real-time indexed session part', {
        sessionId: part.sessionID,
        messageIndex,
        role,
        chunks: indexed.rowIds.length,
        ftsIndexed,
      });
    }

    return ftsIndexed;
  } catch (err) {
    if (isSqliteBusy(err)) {
      scheduleRealtimeBusyRetry(options, options.busyAttempt ?? 0);
      return 0;
    }
    samsDebug.warn('session-embeddings', 'indexSessionPart failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
      sessionId: part.sessionID,
      partId: part.id,
    });
    return 0;
  }
}

/**
 * CP-stm-086 audit S2 — a real-time write that finds the write lock busy (short wait) is not
 * held on OpenCode's thread; it is retried after these delays, then given up.
 *
 * Why retry rather than skip: the batch catch-up re-reads every message AFTER its cursor (real
 * time never moves that cursor), so a skipped write for such a message is indexed by the next
 * run. But a message the batch already consumed - an assistant reply still streaming while a
 * run passed it, indexed with its partial text - is behind the cursor, and only this real-time
 * write would replace that text before stage B's verifier. A retry is idempotent: it re-reads
 * the message from OpenCode's database. After disposal the database is closed and the retry
 * fails quietly in the catch above.
 *
 * Opus recheck C12: the schedule reaches past two minutes (0.5 + 2 + 8 + 30 + 90 s), longer
 * than an older build's startup VACUUM (~64 s on a 1 GB database), which the first 10.5 s did
 * not cover. The timers are unref'd and the retry is idempotent.
 */
const REALTIME_BUSY_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 8_000, 30_000, 90_000];

function scheduleRealtimeBusyRetry(options: Parameters<typeof indexSessionPart>[0], attempt: number): void {
  const delay = REALTIME_BUSY_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) {
    samsDebug.warn('session-embeddings', 'Real-time index write given up: write lock busy after retries', {
      sessionId: options.part.sessionID,
      messageId: options.part.messageID,
      attempts: attempt,
    });
    return;
  }
  const timer = setTimeout(() => {
    // GPT recheck F08: the hook's gate authorized the FIRST call only. By now the session may
    // have been re-homed to another project, the pipeline may have flipped, or the instance
    // may be disposed: re-check before any database access, and drop the retry if it fails.
    let eligible = true;
    try {
      eligible = options.eligible ? options.eligible() : true;
    } catch {
      eligible = false; // fail closed
    }
    if (!eligible) {
      samsDebug.debug('session-embeddings', 'Real-time busy retry dropped: no longer eligible', {
        sessionId: options.part.sessionID,
        messageId: options.part.messageID,
        attempt: attempt + 1,
      });
      return;
    }
    void indexSessionPart({ ...options, busyAttempt: attempt + 1 });
  }, delay);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * GPT recheck F08: the real-time indexing gate the plugin's event hooks apply before the first
 * call, as a function a delayed busy retry re-runs. CP-stm-094 E replaces CP-040's repository-id
 * test with session admission: the session is in this start directory (subject to recorded
 * tenure) or this database already certified it as its own, and the store is known. Fails
 * closed: no ownership, an unknown session or a read error means no indexing. `isActive` adds
 * the hook's lifetime conditions (not disposed, pipeline not `v2-suspected`). The write itself
 * re-checks admission inside its transaction.
 */
export function createRealtimeIndexGate(options: {
  sessionDb: Database;
  samsDb: Database;
  ownership: SessionOwnership | null | undefined;
  sessionId: string;
  isActive?: () => boolean;
}): () => boolean {
  const { sessionDb, samsDb, ownership, sessionId, isActive } = options;
  return () => {
    if (isActive && !isActive()) return false;
    if (!ownership) return false;
    try {
      return admitLegacySession(samsDb, sessionDb, sessionId, ownership).ok;
    } catch {
      return false;
    }
  };
}

/**
 * Module-level mutex — prevents overlapping concurrent embedPendingChunks calls (CP-025).
 * Multiple callers (real-time indexing fire-and-forget, maintenance, startup backfill)
 * can trigger this function concurrently. Without the mutex, they would compete for
 * the same pending rows and waste GPU cycles on redundant work.
 */
let embeddingInProgress = false;
/** CP-stm-086 D12 step 5: background drains wait for the mutex instead of skipping. */
const embeddingMutexWaiters: Array<() => void> = [];

function releaseEmbeddingMutex(): void {
  embeddingInProgress = false;
  const next = embeddingMutexWaiters.shift();
  if (next) next();
}

async function acquireEmbeddingMutexWaiting(): Promise<void> {
  while (embeddingInProgress) {
    await new Promise<void>(resolve => embeddingMutexWaiters.push(resolve));
  }
  embeddingInProgress = true;
}

/**
 * Embed pending session message chunks into vec0 (async helper, batched — CP-025): one pass
 * under the per-process drain mutex. Returns the vectors committed.
 *
 * CP-stm-086 B2: a call that finds the mutex held WAITS for it (FIFO, the same queue the
 * background drain uses) instead of returning 0. Real time used to skip there, and the later
 * drains claim the newest pending rows first, so a skipped message's rows could stay `pending`
 * for hours (6 such messages in the 2026-10-19 post-merge watch). The wait is an await — no lock
 * or transaction is held across it. After it, a disposed caller stops before any database access:
 * `slicer` aborts (SliceAbortedError), and `options.eligible` (the real-time hook's gate) returning
 * false ends the call quietly, leaving the rows `pending` for a later drain.
 *
 * `options.rowIds`: claim exactly these rows (the ones the caller's write produced, while still
 * `pending`), in passes of at most EMBEDDING_MAX_BATCH_SIZE, instead of the newest `limit` pending
 * rows. A waiter that claimed the newest rows could take another writer's rows and leave its own,
 * so every written row is claimed by the drain of the write that produced it. A failed or busy
 * pass leaves its rows `pending` for the next drain, as before.
 */
export async function embedPendingChunks(
  samsDb: Database,
  embeddingProvider: EmbeddingProvider,
  limit: number,
  slicer?: SliceController,
  options?: { rowIds?: readonly number[]; eligible?: () => boolean },
): Promise<number> {
  const waits = embeddingInProgress;
  if (waits) {
    slicer?.pause(); // the mutex wait frees the thread
    await acquireEmbeddingMutexWaiting();
  } else {
    embeddingInProgress = true;
  }
  try {
    if (waits) slicer?.resume(); // throws if aborted while waiting, before any database access
    const rowIds = options?.rowIds;
    if (!rowIds) {
      if (!stillEligible(options?.eligible)) return 0;
      return (await _embedPendingChunksInner(samsDb, embeddingProvider, limit, slicer)).embedded;
    }
    let embedded = 0;
    for (let start = 0; start < rowIds.length; start += EMBEDDING_MAX_BATCH_SIZE) {
      if (!stillEligible(options?.eligible)) {
        samsDebug.debug('session-embeddings', 'Real-time drain stopped: no longer eligible', { rows: rowIds.length - start });
        break;
      }
      const ids = rowIds.slice(start, start + EMBEDDING_MAX_BATCH_SIZE);
      const pass = await _embedPendingChunksInner(samsDb, embeddingProvider, ids.length, slicer, undefined, ids);
      embedded += pass.embedded;
      // A chunk that claimed nothing (its rows were already claimed or written) does not stop the
      // rest; a busy, rolled-back or all-null pass does, leaving the later chunks `pending`.
      if (pass.busy || pass.writeFailed || pass.allNull) break;
    }
    return embedded;
  } finally {
    releaseEmbeddingMutex();
  }
}

/** A caller's eligibility gate (the real-time hook's), failing closed when it throws. */
function stillEligible(eligible: (() => boolean) | undefined): boolean {
  if (!eligible) return true;
  try {
    return eligible();
  } catch {
    return false;
  }
}

export interface PendingDrainResult {
  passes: number;
  embedded: number;
  /** Rows still `pending` when the drain stopped. */
  pendingRemaining: number;
  /** A vector write transaction rolled back; the drain stopped there (GPT recheck A1). */
  writeFailed: boolean;
  /** The write lock stayed busy past the back-off; the drain stopped (audit S2). */
  busyGaveUp: boolean;
  /**
   * Stranding events, not the residual (Opus recheck C9): claims whose release failed (lock
   * still busy, or another owner's transaction open), GPT audit 3. They stay `in_progress`
   * until the next drain pass on this connection releases them as one statement, or a
   * window's startup reset re-queues them; a claim stranded and released later still counts.
   */
  claimsStranded: number;
}

/**
 * CP-stm-086 D12 step 5 — drain the pending backlog in the background.
 *
 * Unlike `embedPendingChunks`, it WAITS for the per-process drain mutex rather than skipping,
 * and loops pass after pass until nothing is pending or a pass embeds nothing (all-null
 * provider, per-item failures, or only stale claims) or a write transaction rolls back (that
 * sub-transaction's rows are released; earlier commits stay), so the backlog D10 freed drains in one
 * run without needing new messages. Each pass's writes are sliced (`writeSessionVectorResults`);
 * the embedding call itself is async (the broker), and the drain checks abort between passes.
 */
export async function drainPendingSessionEmbeddings(options: {
  samsDb: Database;
  embeddingProvider: EmbeddingProvider;
  slicer: SliceController;
  passSize?: number;
  maxPasses?: number;
  /** Audit S2: shared back-off for busy writes (the run's); a default one otherwise. */
  backoff?: BusyBackoff;
}): Promise<PendingDrainResult> {
  const { samsDb, embeddingProvider, slicer } = options;
  const passSize = options.passSize ?? EMBEDDING_MAX_BATCH_SIZE;
  const maxPasses = options.maxPasses ?? Number.POSITIVE_INFINITY;
  const backoff = options.backoff ?? createBusyBackoff(slicer);
  const result: PendingDrainResult = {
    passes: 0, embedded: 0, pendingRemaining: 0, writeFailed: false, busyGaveUp: false, claimsStranded: 0,
  };

  while (result.passes < maxPasses) {
    slicer.throwIfAborted();
    slicer.pause(); // the mutex wait frees the thread (GPT audit)
    await acquireEmbeddingMutexWaiting();
    let pass: PendingPassResult;
    try {
      slicer.resume(); // checks abort after the wait, before any database access
      pass = await _embedPendingChunksInner(samsDb, embeddingProvider, passSize, slicer, backoff);
    } finally {
      releaseEmbeddingMutex();
    }
    result.claimsStranded += pass.stranded ?? 0;
    // GPT audit (2): every exit below is gated, not only the vector-writing one.
    slicer.throwIfAborted();
    if (pass.busy) {
      // Audit S2: the claim, or a result write past its back-off, met a busy write lock.
      // Committed vectors count; then sleep and retry, unless the back-off is spent.
      result.embedded += pass.embedded;
      if (backoff.gaveUp || !(await backoff.wait())) {
        result.busyGaveUp = true;
        break;
      }
      continue;
    }
    backoff.succeeded();
    result.passes++;
    result.embedded += pass.embedded;
    if (pass.writeFailed) {
      result.writeFailed = true;
      break;
    }
    if (pass.embedded === 0) break;
    await slicer.maybeYield();
  }

  slicer.throwIfAborted(); // before the closing read of a possibly closed database
  result.pendingRemaining = samsDb.query<{ c: number }, []>(
    `SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'pending'`
  ).get()?.c ?? 0;
  return result;
}

/** One drain pass: committed vectors, and whether a write transaction rolled back. */
interface PendingPassResult {
  embedded: number;
  writeFailed: boolean;
  /** The claim or a result write found the write lock busy and gave up (audit S2). */
  busy?: boolean;
  /** Claims left `in_progress` because they could not be released (GPT audit 3). */
  stranded?: number;
  /** CP-stm-086 B2: the provider returned no vector for any claimed row (claims released). */
  allNull?: boolean;
}

async function _embedPendingChunksInner(
  samsDb: Database,
  embeddingProvider: EmbeddingProvider,
  limit: number,
  slicer?: SliceController,
  backoff?: BusyBackoff,
  /** CP-stm-086 B2: claim exactly these rows (still `pending`), not the newest `limit`. */
  claimIds?: readonly number[],
): Promise<PendingPassResult> {
  const batchSize = Math.min(limit, EMBEDDING_MAX_BATCH_SIZE);
  const admission = canStoreInto(samsDb, 'vec_session_messages', embeddingProvider.embeddingMode ?? 'gpu');
  if (!admission.allowed) {
    samsDebug.info('session-embeddings', 'Session embedding drain not claimed', { reason: admission.reason });
    return { embedded: 0, writeFailed: false };
  }

  // GPT audit 3: claims an earlier pass could not give back (the lock stayed busy) go first,
  // in one statement (Opus recheck M1). If the lock is still busy, so is the claim below:
  // report busy without a second wait.
  if (releaseStrandedClaims(samsDb) === 'busy') return { embedded: 0, writeFailed: false, busy: true };

  // Claim rows atomically. CP-stm-086 audit S2: a short wait for the write lock; when it is
  // busy nothing is claimed and the pass reports `busy` (the rows stay pending).
  let claimedRows: Array<{ id: number }>;
  try {
    // CP-stm-094 E3.4: claims require the session's own certificate; withheld/unclassified
    // legacy rows are never embedded (no provider call to classify existing text).
    claimedRows = withShortBusyWait(samsDb, () => (claimIds
      ? samsDb.prepare(`
        UPDATE session_message_embeddings SET embedding_status = 'in_progress'
        WHERE embedding_status = 'pending'
          AND id IN (SELECT value FROM json_each(?))
          AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL)
        RETURNING id
      `).all(JSON.stringify(claimIds.slice(0, batchSize)))
      : samsDb.prepare(`
        UPDATE session_message_embeddings SET embedding_status = 'in_progress'
        WHERE id IN (
          SELECT id FROM session_message_embeddings
          WHERE embedding_status = 'pending'
            AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL)
          ORDER BY id DESC
          LIMIT ?
        )
        RETURNING id
      `).all(batchSize)) as Array<{ id: number }>);
  } catch (err) {
    if (isSqliteBusy(err)) return { embedded: 0, writeFailed: false, busy: true };
    throw err;
  }

  if (claimedRows.length === 0) return { embedded: 0, writeFailed: false };

  // Fetch content for claimed rows (content lives in FTS5 table)
  const rowsWithContent: Array<{ id: number; content: string }> = [];
  for (const row of claimedRows) {
    const ftsContent = samsDb.query<{ content: string }, [number]>(
      `SELECT content FROM session_content_fts WHERE rowid = ?`
    ).get(row.id);
    if (ftsContent) {
      rowsWithContent.push({ id: row.id, content: ftsContent.content });
    }
  }

  // Reset any claimed rows that had no FTS content (CP-stm-086 D10: only our own claim), in
  // one statement (Opus recheck M1).
  const contentIds = new Set(rowsWithContent.map(r => r.id));
  const noContentStranded = releaseRemainingClaims(samsDb, claimedRows.filter(row => !contentIds.has(row.id)), 0);

  if (rowsWithContent.length === 0) return { embedded: 0, writeFailed: false, stranded: noContentStranded };

  // Batch embed all texts
  const texts = rowsWithContent.map(r => r.content);
  // Keep each vector's producing attribution across calls/reconnects, never the
  // provider's mutable current connection sampled after the await.
  // GPT audit: the await frees the thread - it is neither slice work nor rested for.
  slicer?.pause();
  // CP-stm-111 v0.5.1: over-long inputs refused before inference; a model failure is retried item by item.
  const { vectors: embeddings, attributions, refused, serviceFailure } =
    await embedDrainBatch(embeddingProvider, texts, { signal: slicer?.signal });
  if (slicer?.signal?.aborted) {
    // GPT audit (2): disposed while the call was out. Nothing below runs - no result write, no
    // completed summary or best-effort release against the now-closed DB. Claims deliberately
    // remain in_progress until the next startup reset; this is interruption, not a clean drain.
    slicer.throwIfAborted();
  }
  slicer?.resume();

  // A service failure after item-by-item vectors or refusals writes those, then stops later chunks (below).
  if (serviceFailure && !refused.some(Boolean) && embeddings.every(vector => vector === null)) {
    // Service condition — release the claims for auto-retry (CP-106 recovery)
    const stranded = releaseRemainingClaims(samsDb, rowsWithContent, 0);
    samsDebug.warn('session-embeddings', 'Batch embedding failed — rows reset to pending', {
      count: rowsWithContent.length, stranded,
    });
    return { embedded: 0, writeFailed: false, stranded: stranded + noContentStranded, allNull: true };
  }

  // CP-stm-086 D10 + recheck N3: content-bound writes, committed and yielded in slices.
  const written = await writeSessionVectorResults(
    samsDb, rowsWithContent, embeddings, attributions, slicer ?? createSliceController(), backoff,
    embeddingProvider.embeddingMode ?? 'gpu', embeddingProvider.dimensions, embeddingProvider.modelId, refused,
  );
  return {
    embedded: written.embedded,
    writeFailed: !written.ok && !written.busy,
    busy: written.busy,
    stranded: written.stranded + noContentStranded,
    // No vector at all (refused, or failed item by item too), or the service failed during the retries:
    // later real-time chunks wait, as before.
    ...(serviceFailure || embeddings.every(vector => vector === null) ? { allNull: true } : {}),
  };
}

// ─── Vector writes bound to the text they embed (CP-stm-086 D10) ─

/**
 * Release one claim: back to `pending` only while it is still OUR `in_progress` claim. A
 * plain reset could undo another process's completed write: a starting window resets every
 * `in_progress` row (plugin/index.ts), so a second drain may have claimed and completed it.
 *
 * Only for one row inside the result-write transaction, where the lock is already held and
 * nothing waits. Sets of claims outside a transaction go through `releaseClaimIds`.
 */
function releaseSessionEmbeddingClaim(samsDb: Database, id: number): boolean {
  try {
    withShortBusyWait(samsDb, () => samsDb.query<void, [number]>(
      `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress'`
    ).run(id));
    return true;
  } catch {
    // Best effort: the claim stays `in_progress` until a window's startup reset re-queues it.
    return false;
  }
}

/**
 * Release a set of claims in ONE statement under one short wait (Opus recheck M1): back to
 * `pending` only while still `in_progress` (D10). Row-by-row releases gave every row its own
 * 50 ms busy wait, so a held lock froze OpenCode's thread about 57 ms per claim - 7.3 s for a
 * 128-claim pass, repeated by the next drain. The statement is atomic: it releases all or
 * nothing, and throws on failure (busy included).
 */
function releaseClaimIds(samsDb: Database, ids: readonly number[]): void {
  if (ids.length === 0) return;
  withShortBusyWait(samsDb, () => samsDb.query<void, [string]>(
    `UPDATE session_message_embeddings SET embedding_status = 'pending'
     WHERE embedding_status = 'in_progress' AND id IN (SELECT value FROM json_each(?))`
  ).run(JSON.stringify(ids)));
}

/**
 * Claims this process could not release (GPT audit 3), by connection. Drains claim only
 * `pending` rows, so a stranded `in_progress` claim would otherwise wait for a window's
 * startup reset; the next drain pass on the connection releases the whole set first.
 */
const strandedClaims = new WeakMap<Database, Set<number>>();

/**
 * Release the claims of rows[from..] as one set; returns how many could not be released (GPT
 * audit 3). Inside another owner's transaction (a release would become part of it), or when
 * the statement fails - the lock still busy after its short wait - the whole set is stranded
 * without trying row by row (Opus recheck M1).
 */
function releaseRemainingClaims(
  samsDb: Database,
  rows: ReadonlyArray<{ id: number }>,
  from: number,
): number {
  const ids: number[] = [];
  for (let i = from; i < rows.length; i++) ids.push(rows[i].id);
  if (ids.length === 0) return 0;
  if (!samsDb.inTransaction) {
    try {
      releaseClaimIds(samsDb, ids);
      return 0;
    } catch {
      // Stranded below; a closed database (disposal) lands here too.
    }
  }
  let set = strandedClaims.get(samsDb);
  if (!set) strandedClaims.set(samsDb, set = new Set());
  for (const id of ids) set.add(id);
  return ids.length;
}

/**
 * Retry this connection's stranded claims as one statement (Opus recheck M1). `'busy'`: the
 * lock is still held - the set is kept, and the caller skips its own claim rather than wait a
 * second time. `'kept'`: an open transaction (it would join it) or another failure.
 */
function releaseStrandedClaims(samsDb: Database): 'none' | 'released' | 'busy' | 'kept' {
  const set = strandedClaims.get(samsDb);
  if (!set || set.size === 0) return 'none';
  if (samsDb.inTransaction) return 'kept';
  try {
    releaseClaimIds(samsDb, [...set]);
  } catch (err) {
    return isSqliteBusy(err) ? 'busy' : 'kept';
  }
  set.clear();
  return 'released';
}

export interface SessionVectorWriteResult {
  embedded: number;
  /** Rows refused before inference (`input_too_long`), marked `failed` and unembeddable (CP-stm-111 v0.5.1). */
  failed: number;
  /** Rows with no vector and no confirmed cause, released to `pending` (CP-106 recovery), never marked. */
  retried: number;
  /** Results discarded because the row is gone or its text changed since the claim. */
  stale: number;
  /** False when a write transaction failed; the remaining claims were released. */
  ok: boolean;
  /** The write lock stayed busy past the back-off; the remaining claims were released (audit S2). */
  busy?: boolean;
  /**
   * Claims that could not be released (the lock stayed busy, or another owner's transaction
   * was open), GPT audit 3. They stay `in_progress` until the next drain pass on this
   * connection releases them as one statement, or a window's startup reset re-queues them.
   */
  stranded: number;
}

/** Back-off for result writes outside a background run (real-time drains): ~10 s in total. */
const DRAIN_WRITE_BUSY_MAX_TOTAL_MS = 10_000;

/**
 * Write one drain's results (CP-stm-086 D10), in transactions that end and yield when the
 * slice budget is spent (recheck N3). Per row, inside the write transaction:
 *
 * - **result:** written only if the embeddings row still exists AND the FTS content at its
 *   row id is exactly the text that was embedded. storeVector owns complete → vector →
 *   produced provenance LAST, with savepoint rollback on an embedding refusal.
 *   Status is not required: a claim another window reset is still a valid result.
 *   If the row exists with different text, its claim is released so the current text is
 *   embedded later; a vanished row gets nothing.
 * - **per-item null:** refused before inference (`input_too_long`) → `failed` and marked unembeddable, only
 *   while still our `in_progress` claim; otherwise released to `pending` (CP-stm-111 v0.5.1).
 *
 * A failed transaction rolls back and releases its own rows and every not-yet-written row.
 */
async function writeSessionVectorResults(
  samsDb: Database,
  rows: ReadonlyArray<{ id: number; content: string }>,
  vectors: ReadonlyArray<Float32Array | null>,
  attributions: ReadonlyArray<VectorAttribution | null> | undefined,
  slicer: SliceController,
  backoff?: BusyBackoff,
  mode: VectorMode = 'gpu',
  dimensions?: number,
  modelId?: string,
  refused?: ReadonlyArray<InputRefusal | null>,
): Promise<SessionVectorWriteResult> {
  const result: SessionVectorWriteResult = { embedded: 0, failed: 0, retried: 0, stale: 0, ok: true, stranded: 0 };
  if (slicer.signal?.aborted) {
    // Disposed while the embedding call was out: write nothing to a closing database.
    slicer.throwIfAborted();
  }
  const busyBackoff = backoff ?? createBusyBackoff(slicer, { maxTotalMs: DRAIN_WRITE_BUSY_MAX_TOTAL_MS });
  let next = 0;
  while (next < rows.length) {
    slicer.throwIfAborted();
    const txStart = next;
    // Counted into `result` only once the transaction commits.
    const tx = { embedded: 0, failed: 0, retried: 0, stale: 0 };
    // Audit S2: a short wait for the lock; when busy, sleep (the thread stays free) and retry,
    // keeping the computed vectors. Past the back-off, give the claims back.
    let began: boolean;
    try {
      began = tryBeginImmediate(samsDb);
    } catch (beginErr) {
      // GPT audit (3): BEGIN itself failed (not busy). Nothing of ours is open, so nothing is
      // rolled back - a ROLLBACK here could end another owner's transaction on this connection.
      // Give the claims back only outside any transaction; otherwise the next start resets them.
      samsDebug.warn('session-embeddings', 'Vector write could not begin - claims released', {
        error: beginErr instanceof Error ? beginErr.message : String(beginErr),
      });
      result.stranded += releaseRemainingClaims(samsDb, rows, next);
      result.ok = false;
      return result;
    }
    if (!began) {
      let retry = false;
      try {
        retry = await busyBackoff.wait();
      } catch (abortErr) {
        if (!slicer.signal?.aborted) releaseRemainingClaims(samsDb, rows, next);
        throw abortErr;
      }
      if (retry) continue;
      // The failed BEGIN has just waited its 50 ms; yield before the release's own short wait,
      // so the two do not form one ~100 ms stretch on the thread (R1 a).
      try {
        await slicer.yield();
      } catch (abortErr) {
        if (!slicer.signal?.aborted) releaseRemainingClaims(samsDb, rows, next);
        throw abortErr;
      }
      // The lock is still held elsewhere, so the release - one statement, one short wait (Opus
      // recheck M1) - can fail too: the claims are counted as stranded (summary
      // `drain.claims_stranded`) and the next drain pass on this connection releases them.
      result.stranded += releaseRemainingClaims(samsDb, rows, next);
      samsDebug.warn('session-embeddings', 'Vector writes deferred: write lock busy — claims released', {
        remaining: rows.length - next, stranded: result.stranded,
      });
      result.ok = false;
      result.busy = true;
      return result;
    }
    busyBackoff.succeeded();
    try {
      do {
        const row = rows[next];
        const vector = vectors[next];
        if (vector) {
          // CP-stm-094 E3.4: the final write also requires the session's own certificate; losing
          // own eligibility during the embedding await blocks publication (the claim goes back).
          const exists = samsDb.query<{ id: number }, [number]>(
            `SELECT e.id FROM session_message_embeddings e
             WHERE e.id = ?
               AND EXISTS (SELECT 1 FROM session_index_directories d
                           WHERE d.session_id = e.session_id AND d.directory_key IS NOT NULL)`
          ).get(row.id);
          const fts = exists
            ? samsDb.query<{ content: string }, [number]>(`SELECT content FROM session_content_fts WHERE rowid = ?`).get(row.id)
            : null;
          if (exists && fts && fts.content === row.content) {
            const stored = storeVector(samsDb, {
              table: 'vec_session_messages', rowid: row.id, sourceText: row.content,
              vector: new Float32Array(vector), attribution: attributions?.[next], path: 'batch', replace: true,
              mode, dimensions, modelId,
            });
            if (stored.stored) tx.embedded++;
            else if (stored.reason === 'source_changed' || stored.reason === 'row_gone') tx.stale++;
            else samsDb.query("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?").run(row.id);
          } else {
            // Original D10 claim/freshness handling: release only an in-progress claim,
            // a no-op on a vanished or newer completed row. A source_changed/row_gone
            // store result above is different: it is left entirely untouched.
            releaseSessionEmbeddingClaim(samsDb, row.id);
            tx.stale++;
          }
        } else if (!refused?.[next]) {
          // CP-stm-111 v0.5.1: no vector and no confirmed cause — back to `pending` (CP-106 recovery), only
          // while still our own in_progress claim; never marked, so a GPU fault cannot drop the row.
          releaseSessionEmbeddingClaim(samsDb, row.id);
          tx.retried++;
        } else {
          // Refused before inference (input_too_long). GPT recheck A1: the same D10
          // predicates as a success — the row still exists and still holds the text that
          // was refused — so a changed row is re-queued, never marked failed for text it no
          // longer has; and only our own in_progress claim is touched.
          const fts = samsDb.query<{ content: string }, [number]>(`SELECT content FROM session_content_fts WHERE rowid = ?`).get(row.id);
          if (fts && fts.content === row.content) {
            const marked = samsDb.query<void, [number]>(
              `UPDATE session_message_embeddings SET embedding_status = 'failed' WHERE id = ? AND embedding_status = 'in_progress'`
            ).run(row.id).changes > 0;
            // Not ours any more (another window completed or re-queued it): left as it is.
            if (marked) { markUnembeddable(samsDb, 'vec_session_messages', row.id, refused[next]!); tx.failed++; }
            else tx.stale++;
          } else {
            releaseSessionEmbeddingClaim(samsDb, row.id);
            tx.stale++;
          }
        }
        next++;
      } while (next < rows.length && !slicer.shouldYield());
      samsDb.exec('COMMIT');
      result.embedded += tx.embedded;
      result.failed += tx.failed;
      result.retried += tx.retried;
      result.stale += tx.stale;
    } catch (txErr) {
      try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
      samsDebug.warn('session-embeddings', 'Batch vec0 write failed — claims released', {
        error: txErr instanceof Error ? txErr.message : String(txErr),
      });
      result.stranded += releaseRemainingClaims(samsDb, rows, txStart);
      result.ok = false;
      return result;
    }
    if (next < rows.length) {
      try {
        await slicer.yield();
      } catch (abortErr) {
        // An ordinary yield failure still gives claims back; disposal cannot touch the DB.
        if (!slicer.signal?.aborted) releaseRemainingClaims(samsDb, rows, next);
        throw abortErr;
      }
    }
  }
  return result;
}

// ─── Orphan Cleanup ────────────────────────────────────────────

/**
 * Clean up the index of sessions deleted from their store (§5.8).
 *
 * CP-stm-094 E5: absence is evidence only for the store that produced the indexed text. A
 * session is removed here when its catalog row names THIS store (`sourceKey`) and this readable
 * store no longer has it; rows tagged with another store, and untagged legacy rows (E3's one-time
 * plan), are never erased by this inference. The former repository-id mismatch arm is gone: no
 * directory-mismatch purge, no erasure of former own history. Without a known store nothing is
 * deleted. Each session is re-tested (tag and absence) inside the deletion transaction.
 *
 * This is a Tier 1 maintenance task — lightweight, no agent reasoning needed.
 *
 * @param sessionDb - Read-only OpenCode session DB
 * @param samsDb - SAMS database with session indexes
 * @param vecAvailable - Whether vec0 tables are available
 * @param sourceKey - The store address of `sessionDb` (session-directory.ts `sessionSourceKey`)
 * @returns Cleanup statistics
 */
export function cleanupOrphanedEmbeddings(
  sessionDb: Database,
  samsDb: Database,
  vecAvailable: boolean,
  sourceKey?: string | null,
): { deletedRows: number; deletedSessions: string[] } {
  if (!sourceKey) return { deletedRows: 0, deletedSessions: [] };
  try {
    const gone = sourceAbsentSessions(sessionDb, samsDb, sourceKey);
    if (gone.length === 0) return { deletedRows: 0, deletedSessions: [] };

    let totalDeleted = 0;
    const deletedSessions: string[] = [];
    const stillGone = sessionDb.query<{ id: string }, [string]>('SELECT id FROM session WHERE id = ?');
    samsDb.exec('BEGIN IMMEDIATE');
    try {
      for (const sessionId of gone) {
        // Recheck under the lock: still tagged with this store, still absent from it.
        if (readCatalogSource(samsDb, sessionId) !== sourceKey || stillGone.get(sessionId) !== null) continue;
        const rowids = samsDb.query<{ id: number }, [string]>(
          `SELECT id FROM session_message_embeddings WHERE session_id = ?`
        ).all(sessionId);
        // CP-063 §13.1a (I): vector, attribution (unconditionally), keyword row, metadata row.
        for (const row of rowids) deleteSessionIndexRow(samsDb, row.id, vecAvailable);
        deleteCatalogRow(samsDb, sessionId);
        totalDeleted += rowids.length;
        deletedSessions.push(sessionId);
      }
      samsDb.exec('COMMIT');
    } catch (txErr) {
      samsDb.exec('ROLLBACK');
      throw txErr;
    }

    return { deletedRows: totalDeleted, deletedSessions };
  } catch (err) {
    samsDebug.warn('session-embeddings', 'cleanupOrphanedEmbeddings failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { deletedRows: 0, deletedSessions: [] };
  }
}

/** The catalog's source tag of a session, or null (no row / untagged). */
function readCatalogSource(samsDb: Database, sessionId: string): string | null {
  return samsDb.query<{ source_key: string | null }, [string]>(
    `SELECT source_key FROM session_index_directories WHERE session_id = ?`
  ).get(sessionId)?.source_key ?? null;
}

/**
 * Sessions tagged with `sourceKey` that this readable store no longer has. The ids are bound as
 * one JSON array per lookup batch, not as placeholders. A read failure throws: an unreadable
 * store is not an empty one.
 */
function sourceAbsentSessions(sessionDb: Database, samsDb: Database, sourceKey: string): string[] {
  const tagged = samsDb.query<{ session_id: string }, [string]>(
    `SELECT session_id FROM session_index_directories WHERE source_key = ?`
  ).all(sourceKey).map(r => r.session_id);
  const gone: string[] = [];
  const lookup = 500;
  for (let i = 0; i < tagged.length; i += lookup) {
    const batch = tagged.slice(i, i + lookup);
    const present = new Set(sessionDb.query<{ id: string }, [string]>(
      `SELECT id FROM session WHERE id IN (SELECT value FROM json_each(?))`
    ).all(JSON.stringify(batch)).map(r => r.id));
    for (const id of batch) if (!present.has(id)) gone.push(id);
  }
  return gone;
}

// ─── Orphan cleanup in the background run (CP-stm-086 audit S4) ─

export interface OrphanCleanupResult {
  /** Sessions tagged with this store that the store no longer has (CP-stm-094 E5). */
  orphanSessions: number;
  /** Rows deleted (committed). */
  deletedRows: number;
  /** Orphan sessions whose rows and record are all gone. */
  deletedSessions: number;
  /**
   * Discovered orphans that a deletion transaction found revived (back in the store) or retagged
   * by another store's committed text write (GPT recheck F09; CP-stm-094 E5); their rows are kept.
   */
  revivedSessions: number;
  /** The write lock stayed busy past the back-off; the rest waits for the next run. */
  busyGaveUp: boolean;
}

/** Rows read per chunk inside a deletion transaction. */
const ORPHAN_CLEANUP_CHUNK_ROWS = 16;

/**
 * Opus recheck S5: one deletion transaction ends after this many rows or this much work,
 * whichever comes first. A vec0 delete dirties pages that only COMMIT writes, after the budget
 * check: with the 20 ms slice budget, slices measured 73-112 ms at 80-100k vectors.
 */
export const ORPHAN_CLEANUP_TX_MAX_ROWS = 16;
export const ORPHAN_CLEANUP_TX_BUDGET_MS = 5;

/** One index row, by id: its vector, attribution, FTS row, then the metadata row. */
export function deleteSessionIndexRow(samsDb: Database, id: number, vecAvailable: boolean): void {
  if (vecAvailable) {
    try {
      samsDb.query<void, [number]>(`DELETE FROM vec_session_messages WHERE rowid = ?`).run(id);
    } catch {
      // vec0 row may not exist (pending status)
    }
  }
  // CP-063 §13.1a (I): attribution follows the vector, unconditionally - the row id is about
  // to be released and may be reused by later indexing.
  samsDb.query("DELETE FROM vector_provenance WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?").run(id);
  // CP-stm-108: the same for every per-space sessions family present (any role).
  removeSpaceFamilyVectors(samsDb, 'sessions', [id]);
  try {
    samsDb.query<void, [number]>(`DELETE FROM session_content_fts WHERE rowid = ?`).run(id);
  } catch {
    // FTS row may not exist
  }
  samsDb.query<void, [number]>(`DELETE FROM session_message_embeddings WHERE id = ?`).run(id);
}

/**
 * CP-stm-086 audit S4 - the deleted-session cleanup as a step of the background run, instead
 * of one unsliced transaction on maintenance's awaited path. Same selection and the same
 * deletions as `cleanupOrphanedEmbeddings` (CP-stm-094 E5: sessions tagged with THIS store that
 * the store no longer has; vector, attribution, FTS and metadata rows, then the session's record
 * once its last chunk is gone), done in small transactions (at most 16 rows or 5 ms of work,
 * Opus recheck S5), one per slice, each of which first re-tests the session's tag and absence
 * (GPT recheck F09): a revived session or a newer custody write by another store wins. Locks
 * are taken with a short wait; a busy lock sleeps on the run's back-off. Without a known store
 * nothing is deleted.
 */
export async function cleanupOrphanedSessionIndexSliced(options: {
  sessionDb: Database;
  samsDb: Database;
  vecAvailable: boolean;
  /** CP-stm-094 E5: this store's address; absence is evidence only for sessions it produced. */
  sourceKey: string | null;
  slicer: SliceController;
  backoff: BusyBackoff;
  chunkRows?: number;
  /** Opus recheck S5: per-transaction caps (tests; defaults 16 rows, 5 ms). */
  txMaxRows?: number;
  txBudgetMs?: number;
  now?: () => number;
  /** Test seam: runs after a session's tag/absence recheck, before its rows are read (inside the transaction). */
  beforeSliceDelete?: (sessionId: string) => void;
}): Promise<OrphanCleanupResult> {
  const { sessionDb, samsDb, vecAvailable, sourceKey, slicer, backoff } = options;
  const txMaxRows = Math.max(1, options.txMaxRows ?? ORPHAN_CLEANUP_TX_MAX_ROWS);
  const chunkRows = Math.min(Math.max(1, options.chunkRows ?? ORPHAN_CLEANUP_CHUNK_ROWS), txMaxRows);
  const txBudgetMs = options.txBudgetMs ?? ORPHAN_CLEANUP_TX_BUDGET_MS;
  const now = options.now ?? (() => performance.now());
  const result: OrphanCleanupResult = {
    orphanSessions: 0, deletedRows: 0, deletedSessions: 0, revivedSessions: 0, busyGaveUp: false,
  };
  if (!sourceKey) return result;

  const tagged = samsDb.query<{ session_id: string }, [string]>(
    `SELECT session_id FROM session_index_directories WHERE source_key = ?`
  ).all(sourceKey).map(r => r.session_id);
  if (tagged.length === 0) return result;
  await slicer.maybeYield();

  // Which of them this store no longer has.
  const orphans: string[] = [];
  const lookup = 500;
  for (let i = 0; i < tagged.length; i += lookup) {
    const batch = tagged.slice(i, i + lookup);
    const present = new Set(sessionDb.query<{ id: string }, [string]>(
      `SELECT id FROM session WHERE id IN (SELECT value FROM json_each(?))`
    ).all(JSON.stringify(batch)).map(r => r.id));
    for (const id of batch) if (!present.has(id)) orphans.push(id);
    await slicer.maybeYield();
  }
  result.orphanSessions = orphans.length;

  const sessionNow = sessionDb.query<{ id: string }, [string]>('SELECT id FROM session WHERE id = ?');
  for (const sessionId of orphans) {
    for (;;) {
      if (!tryBeginImmediate(samsDb)) {
        if (!(await backoff.wait())) {
          result.busyGaveUp = true;
          return result;
        }
        continue;
      }
      backoff.succeeded();
      // GPT recheck F09 / CP-stm-094 E5: the orphan list was built before a yield. Re-test it
      // under the lock, in every deletion transaction: a session back in this store, or one whose
      // text another store has since written (retag), keeps its rows. Synchronous to COMMIT.
      let stillOrphan: boolean;
      try {
        stillOrphan = readCatalogSource(samsDb, sessionId) === sourceKey && sessionNow.get(sessionId) === null;
      } catch (err) {
        try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw err;
      }
      if (!stillOrphan) {
        samsDb.exec('ROLLBACK'); // our own, empty transaction
        result.revivedSessions++;
        break;
      }
      let deleted = 0;
      let done = false;
      const txStart = now();
      try {
        options.beforeSliceDelete?.(sessionId);
        // Opus recheck S5: a small transaction - at most txMaxRows rows or txBudgetMs of work -
        // so the COMMIT that writes the vec0 deletes' dirty pages stays inside a short slice.
        do {
          const rows = samsDb.query<{ id: number }, [string, number]>(
            `SELECT id FROM session_message_embeddings WHERE session_id = ? LIMIT ?`
          ).all(sessionId, Math.min(chunkRows, txMaxRows - deleted));
          if (rows.length === 0) {
            // CP-stm-094 E5: the record goes last, once no chunk of the session remains.
            deleteCatalogRow(samsDb, sessionId);
            done = true;
            break;
          }
          for (const row of rows) deleteSessionIndexRow(samsDb, row.id, vecAvailable);
          deleted += rows.length;
        } while (deleted < txMaxRows && now() - txStart < txBudgetMs && !slicer.shouldYield());
        samsDb.exec('COMMIT');
      } catch (txErr) {
        try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw txErr;
      }
      result.deletedRows += deleted;
      if (done) result.deletedSessions++;
      // One transaction per slice: the commit's cost is part of the slice it ends.
      await slicer.yield();
      if (done) break;
    }
  }
  return result;
}
