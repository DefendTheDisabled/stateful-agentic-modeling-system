/**
 * Session Access Layer — Background Indexing Pipeline (§3.21, §5.8)
 *
 * Reads messages from OpenCode's session DB, chunks text content,
 * populates BOTH session_content_fts (FTS5) AND vec_session_messages (vec0) in sams.db.
 * Tracks progress via `session_embedding_cursor` in project_meta.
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
import {
  SESSION_EMBED_BATCH_SIZE,
  SESSION_EMBED_CHUNK_SIZE,
  SESSION_EMBED_CHUNK_OVERLAP,
  SESSION_CONTENT_PREVIEW_LENGTH,
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_MAX_BATCH_SIZE,
} from '../constants.js';
import { embedDocumentBatch } from '../write/embedding.js';
import { samsDebug } from '../core/debug.js';

// ─── Row interfaces for OpenCode queries ───────────────────────

/** Raw message row with extracted fields from OpenCode DB */
interface RawMessageRow {
  message_id: string;
  session_id: string;
  role: string;
  time_created: number;
}

/** Raw part row from OpenCode DB */
interface RawPartRow {
  part_data: string;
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

// ─── Batch Processing Pipeline ─────────────────────────────────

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
  /** OpenCode project_id to scope indexing to current project (audit fix: GPT HIGH #5) */
  projectId?: string | null;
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
  if (options.projectId === null) {
    samsDebug.warn('session-embeddings', 'processSessionBatch called with null projectId — refusing to index unscoped');
    return { processed: 0, embedded: 0, ftsIndexed: 0, fetched: 0 };
  }

  let processed = 0;
  let embedded = 0;
  let ftsIndexed = 0;

  try {
    // Step 1: Get the cursor — last processed timestamp (ms since epoch)
    const cursorRow = samsDb.query<{ value: string }, [string]>(
      `SELECT value FROM project_meta WHERE key = ?`
    ).get('session_embedding_cursor');

    const cursor = cursorRow ? parseInt(cursorRow.value, 10) : 0;

    // Step 2: Query unprocessed messages from OpenCode DB (oldest unprocessed first)
    // ⚠ Must be ASC order so cursor advances monotonically — DESC with > cursor
    //   would skip all older messages after the first batch (audit fix: GPT HIGH #4).
    // ⚠ Project scoping via session.project_id JOIN (audit fix: GPT HIGH #5).
    // Only user and assistant roles
    const projectFilter = options.projectId
      ? 'AND m.session_id IN (SELECT id FROM session WHERE project_id = ?)'
      : '';
    const messagesSql = `
      SELECT
        m.id AS message_id,
        m.session_id,
        json_extract(m.data, '$.role') AS role,
        m.time_created
      FROM message m
      WHERE m.time_created > ?
        AND json_extract(m.data, '$.role') IN ('user', 'assistant')
        ${projectFilter}
      ORDER BY m.time_created ASC
      LIMIT ?
    `;

    const msgParams: (number | string)[] = [cursor];
    if (options.projectId) msgParams.push(options.projectId);
    msgParams.push(batchSize);

    const messages = sessionDb.query<RawMessageRow, (number | string)[]>(messagesSql)
      .all(...msgParams);

    const fetched = messages.length;
    if (messages.length === 0) return { processed: 0, embedded: 0, ftsIndexed: 0, fetched: 0 };

    // Part query for text extraction
    // ⚠ ORDER BY required for deterministic multi-part concatenation (audit fix: GPT MEDIUM #7)
    const partSql = `
      SELECT p.data AS part_data
      FROM part p
      WHERE p.message_id = ?
        AND p.session_id = ?
        AND json_extract(p.data, '$.type') = 'text'
      ORDER BY p.time_created ASC, p.id ASC
    `;
    const partQuery = sessionDb.query<RawPartRow, [string, string]>(partSql);

    // Prepare SAMS DB statements
    const insertEmbedding = samsDb.query<void, {
      $session_id: string;
      $message_index: number;
      $chunk_index: number;
      $role: string;
      $content_hash: string;
      $content_preview: string;
      $embedding_status: string;
    }>(`
      INSERT OR IGNORE INTO session_message_embeddings
        (session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
      VALUES ($session_id, $message_index, $chunk_index, $role, $content_hash, $content_preview, $embedding_status)
    `);

    // We need the rowid after inserting, so we'll query it back
    const getEmbeddingId = samsDb.query<{ id: number }, [string, number, number]>(
      `SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ? AND chunk_index = ?`
    );

    const insertFTS = samsDb.query<void, {
      $rowid: number;
      $session_id: string;
      $message_id: number;
      $chunk_index: number;
      $content: string;
    }>(`
      INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
      VALUES ($rowid, $session_id, $message_id, $chunk_index, $content)
    `);

    // Determine message_index by ordering within session
    // We need to compute message_index as position within session (0-based, chronological)
    // Cache session message indices to avoid repeated queries
    const sessionMessageIndices = new Map<string, Map<string, number>>();

    /**
     * Get the message_index for a message within its session.
     * Lazily loads and caches the index map per session.
     */
    function getMessageIndex(sessionId: string, messageId: string): number {
      let indexMap = sessionMessageIndices.get(sessionId);
      if (!indexMap) {
        indexMap = new Map<string, number>();
        // Query all user/assistant messages for this session in chronological order
        const sessionMsgs = sessionDb.query<{ id: string }, [string]>(`
          SELECT m.id
          FROM message m
          WHERE m.session_id = ?
            AND json_extract(m.data, '$.role') IN ('user', 'assistant')
          ORDER BY m.time_created ASC
        `).all(sessionId);

        sessionMsgs.forEach((row, idx) => {
          indexMap!.set(row.id, idx);
        });
        sessionMessageIndices.set(sessionId, indexMap);
      }
      return indexMap.get(messageId) ?? 0;
    }

    // Track the max time_created we process for cursor update
    let maxTimestamp = cursor;

    // Process each message
    samsDb.exec('BEGIN IMMEDIATE');
    try {
      for (const msg of messages) {
        // CP-040 audit fix: Always advance cursor past fetched messages, even textless ones.
        // Without this, textless user/assistant messages stall the cursor and cause the
        // full backfill loop to re-fetch the same batch up to MAX_BATCHES times.
        if (msg.time_created > maxTimestamp) {
          maxTimestamp = msg.time_created;
        }

        // Extract text from parts
        const parts = partQuery.all(msg.message_id, msg.session_id);
        const textParts: string[] = [];

        for (const part of parts) {
          try {
            const partData = JSON.parse(part.part_data);
            if (partData.type === 'text' && partData.text) {
              textParts.push(partData.text);
            }
          } catch {
            // Skip malformed part data
          }
        }

        if (textParts.length === 0) continue;

        const fullText = textParts.join('\n');
        const messageIndex = getMessageIndex(msg.session_id, msg.message_id);

        // Chunk the message content
        const chunks = chunkMessage(fullText);

        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
          const chunkText = chunks[chunkIdx];
          const contentHash = computeChunkHash(chunkText);
          const contentPreview = generateContentPreview(chunkText);
          const embeddingStatus = embeddingProvider && vecAvailable ? 'pending' : 'skipped';

          // Insert metadata row
          insertEmbedding.run({
            $session_id: msg.session_id,
            $message_index: messageIndex,
            $chunk_index: chunkIdx,
            $role: msg.role,
            $content_hash: contentHash,
            $content_preview: contentPreview,
            $embedding_status: embeddingStatus,
          });

          // Get the rowid for FTS and vec insertion
          const embRow = getEmbeddingId.get(msg.session_id, messageIndex, chunkIdx);
          if (!embRow) continue;

          const rowid = embRow.id;

          // Insert into FTS5
          try {
            insertFTS.run({
              $rowid: rowid,
              $session_id: msg.session_id,
              $message_id: messageIndex,
              $chunk_index: chunkIdx,
              $content: chunkText,
            });
            ftsIndexed++;
          } catch (ftsErr) {
            // FTS insert may fail if table doesn't exist — log and continue
            samsDebug.warn('session-embeddings', `FTS insert failed for session ${msg.session_id} msg ${messageIndex} chunk ${chunkIdx}`, {
              error: ftsErr instanceof Error ? ftsErr.message : String(ftsErr),
            });
          }
        }

        processed++;
      }

      // Update cursor
      if (maxTimestamp > cursor) {
        samsDb.exec(`
          INSERT OR REPLACE INTO project_meta (key, value, modified_at)
          VALUES ('session_embedding_cursor', '${maxTimestamp}', datetime('now'))
        `);
      }

      samsDb.exec('COMMIT');
    } catch (txErr) {
      samsDb.exec('ROLLBACK');
      throw txErr;
    }

    // Step 6: Generate embeddings outside transaction (async, potentially slow)
    // ⚠ Embedding MUST be done outside transaction to avoid holding write lock (HM-02-001 pattern)
    // CP-025: Batched embedding — claims rows per-chunk to limit crash blast radius
    if (embeddingProvider && vecAvailable) {
      const pendingLimit = batchSize * 5;

      // Process in chunks, claiming one batch at a time to limit blast radius on crash
      let totalEmbedded = 0;
      while (totalEmbedded < pendingLimit) {
        const chunkSize = Math.min(EMBEDDING_BATCH_SIZE, pendingLimit - totalEmbedded);

        // Claim next chunk atomically
        const claimed = samsDb.prepare(`
          UPDATE session_message_embeddings SET embedding_status = 'in_progress'
          WHERE id IN (
            SELECT id FROM session_message_embeddings
            WHERE embedding_status = 'pending'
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

        // Reset any claimed rows without FTS content
        const chunkContentIds = new Set(rowsWithContent.map(r => r.id));
        for (const row of claimed) {
          if (!chunkContentIds.has(row.id)) {
            samsDb.query<void, [number]>(
              `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
            ).run(row.id);
          }
        }

        if (rowsWithContent.length === 0) break;

        // Batch embed
        const texts = rowsWithContent.map(r => r.content);
        const batchEmbeddings = await embedDocumentBatch(embeddingProvider, texts);

        const allFailed = batchEmbeddings.every(e => e === null);

        if (allFailed) {
          // Transient failure — reset to pending, stop processing more chunks
          for (const row of claimed) {
            if (chunkContentIds.has(row.id)) {
              samsDb.query<void, [number]>(
                `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
              ).run(row.id);
            }
          }
          break;
        }

        // Write batch results in single transaction
        samsDb.exec('BEGIN IMMEDIATE');
        try {
          for (let i = 0; i < rowsWithContent.length; i++) {
            const row = rowsWithContent[i];
            const embedding = batchEmbeddings[i];
            if (embedding) {
              samsDb.query<void, [number, Float32Array]>(
                `INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)`
              ).run(row.id, new Float32Array(embedding));
              samsDb.query<void, [number]>(
                `UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id = ?`
              ).run(row.id);
              totalEmbedded++;
            } else {
              // Per-item failure
              samsDb.query<void, [number]>(
                `UPDATE session_message_embeddings SET embedding_status = 'failed' WHERE id = ?`
              ).run(row.id);
            }
          }
          samsDb.exec('COMMIT');
        } catch (vecErr) {
          samsDb.exec('ROLLBACK');
          samsDebug.warn('session-embeddings', 'Batch vec0 write failed', {
            batchSize: rowsWithContent.length,
            error: vecErr instanceof Error ? vecErr.message : String(vecErr),
          });
          // Reset batch to pending for retry
          for (const row of rowsWithContent) {
            try {
              samsDb.query<void, [number]>(
                `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
              ).run(row.id);
            } catch { /* best effort */ }
          }
          break;  // Stop processing more chunks after tx failure
        }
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
    end?: number;        // Set when part is completed — our indexing trigger
  };
  [key: string]: unknown; // Other fields (state, etc.)
}

/**
 * Index a single completed text part from an OpenCode Bus event.
 *
 * Called in real-time as text parts complete (both user and assistant messages).
 * Reads the authoritative content from the event payload (which mirrors the DB write).
 * Inserts into session_message_embeddings + session_content_fts synchronously (~1ms per chunk).
 * Queues vec0 embedding asynchronously (fire-and-forget).
 *
 * ⚠ The OpenCode SQLite DB is the immutable source of truth. The event payload
 *   carries the exact data written to the DB (event fires via Database.effect()
 *   after sync write). ICM never modifies the DB — only the in-memory array.
 * ⚠ Text parts fire message.part.updated at least twice: creation (text="", no time.end)
 *   and completion (full text, time.end set). Only index when time.end is present.
 * ⚠ Must be idempotent — INSERT OR IGNORE handles duplicate indexing attempts.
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
}): Promise<number> {
  const { samsDb, sessionDb, part, embeddingProvider, vecAvailable } = options;

  // Guard: only trigger on completed text parts
  if (part.type !== 'text' || !part.time?.end || !part.text) {
    return 0;
  }

  let ftsIndexed = 0;

  try {
    // Determine role from OpenCode DB
    const msgRow = sessionDb.query<{ data: string }, [string]>(
      `SELECT data FROM message WHERE id = ?`
    ).get(part.messageID);

    let role = 'unknown';
    if (msgRow) {
      try {
        const msgData = JSON.parse(msgRow.data);
        role = msgData.role ?? 'unknown';
      } catch { /* use 'unknown' */ }
    }

    // Skip non-user/assistant roles
    if (role !== 'user' && role !== 'assistant') return 0;

    // Query ALL completed text parts for this message (not just the triggering part).
    // A single message can have multiple text parts (e.g., assistant: text → tool → more text).
    // Each part completion re-indexes the full message — latest version wins.
    // This mirrors processSessionBatch() which concatenates all text parts per message.
    const allParts = sessionDb.query<{ data: string }, [string, string]>(`
      SELECT p.data AS data
      FROM part p
      WHERE p.message_id = ? AND p.session_id = ?
        AND json_extract(p.data, '$.type') = 'text'
        AND json_extract(p.data, '$.time.end') IS NOT NULL
      ORDER BY p.time_created ASC, p.id ASC
    `).all(part.messageID, part.sessionID);

    const textParts: string[] = [];
    for (const p of allParts) {
      try {
        const pd = JSON.parse(p.data);
        if (pd.text) textParts.push(pd.text);
      } catch { /* skip malformed */ }
    }
    const fullText = textParts.join('\n').trim();
    if (fullText.length === 0) return 0;

    // Resolve message_index (position within session, 0-based chronological)
    const sessionMsgs = sessionDb.query<{ id: string }, [string]>(`
      SELECT m.id
      FROM message m
      WHERE m.session_id = ?
        AND json_extract(m.data, '$.role') IN ('user', 'assistant')
      ORDER BY m.time_created ASC
    `).all(part.sessionID);

    let messageIndex = 0;
    for (let i = 0; i < sessionMsgs.length; i++) {
      if (sessionMsgs[i].id === part.messageID) {
        messageIndex = i;
        break;
      }
    }

    // Chunk the full concatenated text
    const chunks = chunkMessage(fullText);
    if (chunks.length === 0) return 0;

    // Insert FTS5 + metadata rows in a transaction.
    // Uses INSERT OR REPLACE so subsequent text part completions overwrite earlier partial indexes.
    // This handles multi-text-part messages: each part completion re-indexes the full concatenated
    // message content. The final text part event produces the complete content.
    samsDb.exec('BEGIN IMMEDIATE');
    try {
      // First, clear any existing rows for this message to handle re-indexing cleanly.
      // This ensures chunk count changes (from more text parts) don't leave orphan chunks.
      const existingRows = samsDb.query<{ id: number }, [string, number]>(
        `SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ?`
      ).all(part.sessionID, messageIndex);

      for (const row of existingRows) {
        try { samsDb.query<void, [number]>(`DELETE FROM session_content_fts WHERE rowid = ?`).run(row.id); } catch { /* ignore */ }
      }
      samsDb.query<void, [string, number]>(
        `DELETE FROM session_message_embeddings WHERE session_id = ? AND message_index = ?`
      ).run(part.sessionID, messageIndex);

      const insertEmbedding = samsDb.query<void, {
        $session_id: string;
        $message_index: number;
        $chunk_index: number;
        $role: string;
        $content_hash: string;
        $content_preview: string;
        $embedding_status: string;
      }>(`
        INSERT INTO session_message_embeddings
          (session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
        VALUES ($session_id, $message_index, $chunk_index, $role, $content_hash, $content_preview, $embedding_status)
      `);

      const getEmbeddingId = samsDb.query<{ id: number }, [string, number, number]>(
        `SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ? AND chunk_index = ?`
      );

      const insertFTS = samsDb.query<void, {
        $rowid: number;
        $session_id: string;
        $message_id: number;
        $chunk_index: number;
        $content: string;
      }>(`
        INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
        VALUES ($rowid, $session_id, $message_id, $chunk_index, $content)
      `);

      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const chunkText = chunks[chunkIdx];
        const contentHash = computeChunkHash(chunkText);
        const contentPreview = generateContentPreview(chunkText);
        const embeddingStatus = embeddingProvider && vecAvailable ? 'pending' : 'skipped';

        // Insert metadata row
        insertEmbedding.run({
          $session_id: part.sessionID,
          $message_index: messageIndex,
          $chunk_index: chunkIdx,
          $role: role,
          $content_hash: contentHash,
          $content_preview: contentPreview,
          $embedding_status: embeddingStatus,
        });

        // Get rowid for FTS insertion
        const embRow = getEmbeddingId.get(part.sessionID, messageIndex, chunkIdx);
        if (!embRow) continue;

        // Insert into FTS5
        try {
          insertFTS.run({
            $rowid: embRow.id,
            $session_id: part.sessionID,
            $message_id: messageIndex,
            $chunk_index: chunkIdx,
            $content: chunkText,
          });
          ftsIndexed++;
        } catch (ftsErr) {
          samsDebug.warn('session-embeddings', 'FTS5 insert failed in real-time indexing', {
            error: ftsErr instanceof Error ? ftsErr.message : String(ftsErr),
          });
        }
      }

      samsDb.exec('COMMIT');
    } catch (txErr) {
      samsDb.exec('ROLLBACK');
      throw txErr;
    }

    // Advance cursor so startup backfill doesn't re-process these messages.
    // Uses the part's time.end (ms since epoch) as cursor value — same unit as message.time_created.
    if (ftsIndexed > 0 && part.time?.end) {
      try {
        samsDb.query<void, [number, number]>(
          `UPDATE project_meta SET value = ?, modified_at = datetime('now')
           WHERE key = 'session_embedding_cursor' AND CAST(value AS INTEGER) < ?`
        ).run(part.time.end, part.time.end);
      } catch { /* Non-fatal — cursor advancement is an optimization, not required for correctness */ }
    }

    // Async vec0 embedding (fire-and-forget, outside transaction per HM-02-001)
    if (embeddingProvider && vecAvailable && ftsIndexed > 0) {
      // Don't await — fire and forget
      embedPendingChunks(samsDb, embeddingProvider, chunks.length).catch((err) => {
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
        chunks: chunks.length,
        ftsIndexed,
      });
    }

    return ftsIndexed;
  } catch (err) {
    samsDebug.warn('session-embeddings', 'indexSessionPart failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
      sessionId: part.sessionID,
      partId: part.id,
    });
    return 0;
  }
}

/**
 * Module-level mutex — prevents overlapping concurrent embedPendingChunks calls (CP-025).
 * Multiple callers (real-time indexing fire-and-forget, maintenance, startup backfill)
 * can trigger this function concurrently. Without the mutex, they would compete for
 * the same pending rows and waste GPU cycles on redundant work.
 */
let embeddingInProgress = false;

/**
 * Embed pending session message chunks into vec0 (async helper, batched — CP-025).
 * Processes recently-added rows with embedding_status='pending'.
 * Uses mutex to prevent concurrent invocations and batch embedding for throughput.
 */
async function embedPendingChunks(
  samsDb: Database,
  embeddingProvider: EmbeddingProvider,
  limit: number,
): Promise<number> {
  if (embeddingInProgress) {
    samsDebug.debug('session-embeddings', 'embedPendingChunks already in progress — skipping');
    return 0;
  }

  embeddingInProgress = true;
  try {
    return await _embedPendingChunksInner(samsDb, embeddingProvider, limit);
  } finally {
    embeddingInProgress = false;
  }
}

async function _embedPendingChunksInner(
  samsDb: Database,
  embeddingProvider: EmbeddingProvider,
  limit: number,
): Promise<number> {
  const batchSize = Math.min(limit, EMBEDDING_MAX_BATCH_SIZE);

  // Claim rows atomically
  const claimedRows = samsDb.prepare(`
    UPDATE session_message_embeddings SET embedding_status = 'in_progress'
    WHERE id IN (
      SELECT id FROM session_message_embeddings
      WHERE embedding_status = 'pending'
      ORDER BY id DESC
      LIMIT ?
    )
    RETURNING id
  `).all(batchSize) as Array<{ id: number }>;

  if (claimedRows.length === 0) return 0;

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

  // Reset any claimed rows that had no FTS content
  const contentIds = new Set(rowsWithContent.map(r => r.id));
  for (const row of claimedRows) {
    if (!contentIds.has(row.id)) {
      samsDb.query<void, [number]>(
        `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
      ).run(row.id);
    }
  }

  if (rowsWithContent.length === 0) return 0;

  // Batch embed all texts
  const texts = rowsWithContent.map(r => r.content);
  const embeddings = await embedDocumentBatch(embeddingProvider, texts);

  const allFailed = embeddings.every(e => e === null);

  if (allFailed) {
    // Transient failure — reset to pending for auto-retry
    for (const row of rowsWithContent) {
      samsDb.query<void, [number]>(
        `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
      ).run(row.id);
    }
    samsDebug.warn('session-embeddings', 'Batch embedding failed — rows reset to pending', {
      count: rowsWithContent.length,
    });
    return 0;
  }

  // Write results in single transaction
  let embedded = 0;
  samsDb.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < rowsWithContent.length; i++) {
      const row = rowsWithContent[i];
      const embedding = embeddings[i];

      if (embedding) {
        samsDb.query<void, [number, Float32Array]>(
          `INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)`
        ).run(row.id, new Float32Array(embedding));  // Copy from shared buffer
        samsDb.query<void, [number]>(
          `UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id = ?`
        ).run(row.id);
        embedded++;
      } else {
        // Per-item failure (provider-confirmed null) — mark as failed
        samsDb.query<void, [number]>(
          `UPDATE session_message_embeddings SET embedding_status = 'failed' WHERE id = ?`
        ).run(row.id);
      }
    }
    samsDb.exec('COMMIT');
  } catch (txErr) {
    samsDb.exec('ROLLBACK');
    samsDebug.warn('session-embeddings', 'Batch vec0 write failed — rows reset to pending', {
      error: txErr instanceof Error ? txErr.message : String(txErr),
    });
    // Reset all to pending for retry (embeddings lost, will re-embed)
    for (const row of rowsWithContent) {
      try {
        samsDb.query<void, [number]>(
          `UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = ?`
        ).run(row.id);
      } catch { /* best effort */ }
    }
  }

  return embedded;
}

// ─── Orphan Cleanup ────────────────────────────────────────────

/**
 * Clean up orphaned embeddings — sessions deleted from OpenCode (§5.8).
 *
 * Compare session_ids in SAMS session_message_embeddings against OpenCode session table.
 * Delete rows (embeddings + FTS + vec) for sessions that no longer exist.
 *
 * This is a Tier 1 maintenance task — lightweight, no agent reasoning needed.
 *
 * @param sessionDb - Read-only OpenCode session DB
 * @param samsDb - SAMS database with session indexes
 * @param vecAvailable - Whether vec0 tables are available
 * @returns Cleanup statistics
 */
export function cleanupOrphanedEmbeddings(
  sessionDb: Database,
  samsDb: Database,
  vecAvailable: boolean,
  projectId?: string | null,
): { deletedRows: number; deletedSessions: string[] } {
  try {
    // Get all distinct session_ids from SAMS embeddings
    const samsSessionIds = samsDb.query<{ session_id: string }, []>(
      `SELECT DISTINCT session_id FROM session_message_embeddings`
    ).all();

    if (samsSessionIds.length === 0) {
      return { deletedRows: 0, deletedSessions: [] };
    }

    // Check which still exist in OpenCode's session table
    const existingIds = new Set<string>();
    // Query in batches to avoid SQL parameter limits
    const batchSize = 500;
    for (let i = 0; i < samsSessionIds.length; i += batchSize) {
      const batch = samsSessionIds.slice(i, i + batchSize);
      const placeholders = batch.map(() => '?').join(',');
      const rows = sessionDb.query<{ id: string }, string[]>(
        `SELECT id FROM session WHERE id IN (${placeholders})`
      ).all(...batch.map(r => r.session_id));
      for (const r of rows) existingIds.add(r.id);
    }

    // Find orphaned session_ids (in SAMS but not in OpenCode)
    const orphanedIds = samsSessionIds
      .map(r => r.session_id)
      .filter(id => !existingIds.has(id));

    // CP-040: Also detect cross-project contamination (sessions that exist but belong to other projects)
    if (projectId) {
      const orphanedSet = new Set(orphanedIds);
      const nonOrphanIds = samsSessionIds
        .map(r => r.session_id)
        .filter(id => !orphanedSet.has(id)); // not already orphaned

      // Check in batches to avoid SQL parameter limits
      for (let i = 0; i < nonOrphanIds.length; i += batchSize) {
        const batch = nonOrphanIds.slice(i, i + batchSize);
        const placeholders = batch.map(() => '?').join(',');
        const crossProjectRows = sessionDb.query<{ id: string }, string[]>(
          `SELECT id FROM session WHERE id IN (${placeholders}) AND project_id != ?`
        ).all(...batch, projectId);
        for (const r of crossProjectRows) {
          orphanedIds.push(r.id);
        }
      }
    }

    if (orphanedIds.length === 0) {
      return { deletedRows: 0, deletedSessions: [] };
    }

    let totalDeleted = 0;

    samsDb.exec('BEGIN IMMEDIATE');
    try {
      for (const sessionId of orphanedIds) {
        // Get rowids before deletion (needed for FTS and vec cleanup)
        const rowids = samsDb.query<{ id: number }, [string]>(
          `SELECT id FROM session_message_embeddings WHERE session_id = ?`
        ).all(sessionId);

        if (rowids.length === 0) continue;

        // Delete from vec0 if available
        if (vecAvailable) {
          for (const row of rowids) {
            try {
              samsDb.query<void, [number]>(
                `DELETE FROM vec_session_messages WHERE rowid = ?`
              ).run(row.id);
            } catch {
              // vec0 row may not exist (pending status)
            }
          }
        }

        // Delete from FTS5
        for (const row of rowids) {
          try {
            samsDb.query<void, [number]>(
              `DELETE FROM session_content_fts WHERE rowid = ?`
            ).run(row.id);
          } catch {
            // FTS row may not exist
          }
        }

        // Delete from session_message_embeddings
        const result = samsDb.query<void, [string]>(
          `DELETE FROM session_message_embeddings WHERE session_id = ?`
        ).run(sessionId);

        totalDeleted += rowids.length;
      }

      samsDb.exec('COMMIT');
    } catch (txErr) {
      samsDb.exec('ROLLBACK');
      throw txErr;
    }

    return {
      deletedRows: totalDeleted,
      deletedSessions: orphanedIds,
    };
  } catch (err) {
    samsDebug.warn('session-embeddings', 'cleanupOrphanedEmbeddings failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { deletedRows: 0, deletedSessions: [] };
  }
}
