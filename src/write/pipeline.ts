/**
 * Module 2 — Write Processing Pipeline (§4.2)
 * 14-step pipeline for sams_write:
 *   validate → defaults → hash → embed → AUDN → create/reinforce/suggest
 *
 * ⚠ embedDocument() MUST complete BEFORE BEGIN IMMEDIATE transaction (HM-02-001)
 * ⚠ Short-entry passthrough precedes optional agent summaries (CP-stm-084)
 * ⚠ Hash-first AUDN — skip embedding on exact hash match (HM-02-002)
 * ⚠ foundational auto-default is app logic (constraint, project_state → 1) (HM-02-005)
 */

import { Database } from 'bun:sqlite';
import type { WriteInput, WriteOutput, EmbeddingProvider, SessionContext, EntryType, InjectionPriority, AttributedEmbedding, WriteEmbeddingNote, SemanticUnavailableInfo } from '../types.js';
import { ENTRY_TYPES, assertActiveEntryType } from '../types.js';
import { storeVector, spaceFromAttribution, meaningUsable, VECTOR_REASON_PHRASES, type StoreResult } from '../embedding/vector-space.js';
import { getSemanticUnavailableInfo } from '../core/embedding-health.js';
import { loadGpuRecoverySnapshot } from '../embedding/broker/failure-record.js';
import { recordQueryEmbeddingMiss } from '../core/embedding-operational-log.js';
import { embedInline, inlineRoute, storeStateInline } from './embedding-route.js';
import {
  DEFAULT_CONFIDENCE,
  CONFIDENCE_REINFORCE_RATE,
  COMPACT_SUMMARY_PASSTHROUGH_TOKENS,
  COMPACT_SUMMARY_MAX_CHARS,
  COMPACT_SUMMARY_MIN_CHARS,
} from '../constants.js';
import { ValidationError } from '../errors.js';
import { normalizeForHashing } from '../injection/anti-feedback.js';
import { requireEntryId } from '../read/tools.js';
import { checkAUDN, type AUDNDecision } from './audn.js';
import { porterStem } from '../utils/porter.js';
import { samsDebug } from '../core/debug.js';
import { readSessionCounter } from '../core/session-clock.js';
import { maintainWrittenCoverage } from './search-coverage-maintenance.js';
import { readJournalImage, journalTimestamp, journalImageChanges, stampWriteId } from './history.js';
import { contentMarker, linkClock, noLinksPlan, notStoredResult, parseLinkRequest, placeLinksKey, planLinks, refuseLinkToNewNumber,
  requireLinksColumn, resolveLinkRequest, finishLinks } from '../core/entry-links.js';
import { ownProjectForms } from '../core/citations.js';

interface WritePipelineOptions {
  /** System-generated only after writeEntry has resolved a genuine target route. */
  crossProjectRouting?: {
    sourceProjectId?: string;
    sourceExecutorSessionId?: string;
    sourceSessionIndex: number | null;
    isForeignProject: boolean;
  };
  /**
   * CP-stm-091 C11: library migrations only; no tool or bridge passes it. The entry and its creation
   * history row carry this actor category from the creating transaction (bootstrap's 'system').
   */
  actorType?: 'system';
  /** CP-stm-108: test seam for the inline route's space provider (production: providerForSpace). */
  spaceResolver?: Parameters<typeof inlineRoute>[3];
  /** CP-stm-128: the registry of projects, for link addresses naming another project (none: those are refused). */
  federationDb?: Database | null;
}

/**
 * Legacy writer compatibility: withdraw a false complete status after a vector INSERT
 * failed. CP106 writers instead insert pending and use storeVector. A status write also
 * invalidates provenance, including when an older writer calls this helper.
 */
export function markVectorWriteFailedPending(db: Database, id: number, entryId: string, err: unknown): void {
  db.run(`UPDATE state_entries SET embedding_status = 'pending' WHERE id = ?`, [id]);
  samsDebug.warn('write', 'Vector write failed — entry queued for backfill', {
    entryId,
    error: err instanceof Error ? err.message : String(err),
  });
}

/** This describes a saved pending row, never an AUDN non-write or a later owner's row. */
export function pendingEmbeddingNote(
  db: Database,
  provider: EmbeddingProvider | null,
  result?: StoreResult,
  produced?: AttributedEmbedding,
): WriteEmbeddingNote | undefined {
  if (result?.stored || (result && (result.reason === 'source_changed' || result.reason === 'row_gone'))) return undefined;
  // CP-stm-106 G1 R-2: a caller that supplies no producer asked for no vector (CP-060's semantic executor,
  // provider-less migrations). Its row stays pending for the drains exactly as before CP-106, and its result keeps
  // the pre-CP-106 key set that CP-060's post-execution verifier pins. The 2.3.1 note reports why a REQUESTED
  // vector was not stored (outage, refusal, unavailable producer); with no producer there is nothing to report.
  if (!provider) return undefined;
  try { return buildPendingEmbeddingNote(db, provider, result, produced); }
  catch {
    // Optional diagnostics cannot turn an embedding refusal into a failed primary write.
    return { status: 'pending', reason: 'embedding_unavailable',
      note: 'no vector was stored; the saved entry remains queued; embedding diagnostics are unavailable; no rewrite needed' };
  }
}

function buildPendingEmbeddingNote(
  db: Database, provider: EmbeddingProvider | null, result?: Exclude<StoreResult, { stored: true }>, produced?: AttributedEmbedding,
): WriteEmbeddingNote {
  if (provider?.embeddingModeConflict) return {
    status: 'pending', reason: 'mode_conflict',
    note: "no vector was stored; close the windows running the other embedding mode, then retry embedding; the saved entry needs no rewrite",
  };
  if (result && result.reason === 'space_mismatch') {
    const space = spaceFromAttribution(produced?.attribution, provider?.dimensions, provider?.modelId);
    const reason = meaningUsable(db, 'vec_state_entries', space).reason === 'model_files_differ'
      ? 'model_files_differ' : 'space_mismatch';
    return { status: 'pending', reason,
      note: `the vector waits until this project's vectors can be re-made in this computer's space; ${VECTOR_REASON_PHRASES[reason]}; the user decides configuration or re-making` };
  }
  if (result && (result.reason === 'unknown_binding' || result.reason === 'binding_not_admitted')) return {
    status: 'pending', reason: 'binding_not_admitted', detail: result.reason,
    note: 'the vector waits for configuration that supplies attribution on a binding admitted for this mode; operator: correct the configuration',
  };
  const unavailable = getSemanticUnavailableInfo();
  if ((provider?.embeddingMode ?? 'gpu') === 'gpu' && provider?.brokerRuntimeDirectory) {
    const recovery = loadGpuRecoverySnapshot(provider.brokerRuntimeDirectory);
    if (recovery.state === 'recovering' || recovery.state === 'needs_attention') return {
      status: 'pending', reason: recovery.state === 'needs_attention' ? 'gpu_needs_attention' : 'gpu_recovering',
      note: 'the vector is made automatically when the GPU returns; no retry or rewrite needed; '
        + (recovery.state === 'needs_attention' ? 'lead agent: see setup action in sams_status' : 'retries by itself'),
    };
  }
  if (produced?.miss) return {
    status: 'pending', reason: 'query_embedding_missed', detail: produced.miss,
    note: `${VECTOR_REASON_PHRASES.query_embedding_missed}; the saved entry is queued for automatic embedding; no retry or rewrite needed`,
  };
  return {
    status: 'pending', reason: result && !result.stored && result.reason === 'invalid_vector' ? 'invalid_vector'
      : result && !result.stored && result.reason === 'vector_write_failed' ? 'vector_write_failed' : 'embedding_unavailable',
    ...(result && !result.stored && (result.reason === 'invalid_vector' || result.reason === 'vector_write_failed')
      ? { detail: result.reason } : {}),
    note: unavailable?.reason === 'terminal_device_loss' || unavailable?.reason === 'ownership_stall'
      ? 'no vector was stored; the saved entry remains queued; operator: replace the affected process to resume embedding; no rewrite needed'
      : 'no vector was stored; the saved entry is queued for automatic embedding; no retry or rewrite needed',
  };
}


/**
 * Execute the full write processing pipeline (§4.2).
 *
 * Steps:
 * 1. Validate input (type, content required)
 * 2. Assign defaults (section, title, tags, confidence, foundational, injection_priority)
 * 3. Generate entry_id (atomic increment from project_meta.entry_sequence)
 * 4. Compute estimated_tokens (ceil(char_count / 4))
 * 5. Tag auto-generation (TF-IDF or frequency-based)
 * 6. Compact summary generation (extractive: first ~100 words)
 * 7. Compute content_hash (SHA-256 of normalized content)
 * 8. Check for exact hash match → REINFORCE without embedding
 * 9. Generate embedding (ASYNC — BEFORE transaction) if no hash match
 * 10. AUDN similarity check (if no hash match and no skip)
 * 11. Handle AUDN decision (CREATE / REINFORCE / MERGE_SUGGESTED)
 * 12. INSERT in transaction (BEGIN IMMEDIATE)
 * 13. Record state_history, write_audit_log, vec_state_entries
 * 14. COMMIT
 */
export async function processWritePipeline(
  db: Database,
  input: WriteInput,
  embeddingProvider: EmbeddingProvider | null,
  sessionContext?: SessionContext,
  options?: WritePipelineOptions,
): Promise<WriteOutput> {
  // ─── Step 1: Validate input ───────────────────────────────────
  if (!input.type) {
    throw new ValidationError('type is required', 'type');
  }
  assertActiveEntryType(input.type);
  if (!input.content || input.content.trim().length === 0) {
    throw new ValidationError('content is required and must be non-empty', 'content');
  }

  let sourceId: number | null = null;
  if (input.source_entry_id) {
    const resolved = requireEntryId(db, input.source_entry_id, 'source_entry_id', input.target_project);
    const sourceRow = db.query<{ id: number; type: string }, [string]>(
      `SELECT id, type FROM state_entries WHERE entry_id = ?`
    ).get(resolved);
    if (!sourceRow) {
      throw new ValidationError(`source_entry_id not found: ${input.source_entry_id}`, 'source_entry_id');
    }
    assertActiveEntryType(sourceRow.type, 'source_entry_id');
    sourceId = sourceRow.id;
  }

  // CP-stm-128: a new entry holds no links, so every link refusal is made here, before any read or write; only a link
  // to the number this entry takes waits for that number, inside the transaction.
  const linkRequest = parseLinkRequest(input, { db, federationDb: options?.federationDb ?? null, allowChange: false });
  requireLinksColumn(db, linkRequest);
  // A write with no link argument does no link work at all: no project lookup here, no plan or hash below.
  const ownProject = linkRequest.mode === 'none' ? '' : ownProjectForms(db).canonical;
  const links = resolveLinkRequest(linkRequest, { held: [], ownProject, selfNumbers: [], replacedNumbers: [] });

  // ─── Step 2: Assign defaults (§4.4) ──────────────────────────
  const section = input.section ?? deriveSection(input.type);
  const title = input.title ?? deriveTitle(input.content);
  const tags = input.tags ?? [];
  const triggers = input.triggers ?? null;
  const confidence = input.confidence ?? DEFAULT_CONFIDENCE;
  const confidenceSource = input.confidence_source ?? 'inferred';
  const epistemicStatus = input.epistemic_status ?? 'asserted';
  const validAt = input.valid_at ?? null;
  const preserveUntil = input.preserve_until ?? null;

  // foundational: auto-set for constraint and project_state (HM-02-005)
  const foundational = input.foundational !== undefined
    ? (input.foundational ? 1 : 0)
    : deriveFoundational(input.type);

  // injection_priority: auto-assign by type/section rules (§4.4)
  const injectionPriority = input.injection_priority ?? deriveInjectionPriority(input.type, section);

  // Actor attribution: on_behalf_of_* → logical attribution (§4.1)
  // The supplied framework role is never stored as a role: every role vocabulary,
  // ACF or otherwise, normalizes to actor category 'agent' (Decision 45, HM-01-010).
  const actorType = options?.actorType ?? 'agent';
  const actorId = input.on_behalf_of_actor_id ?? sessionContext?.agent_name ?? 'unknown';
  const directorSessionId = input.on_behalf_of_session_id ?? sessionContext?.session_id ?? null;
  const executorSessionId = sessionContext?.session_id ?? null;

  // ─── Step 4: Compute estimated_tokens ─────────────────────────
  const estimatedTokens = Math.ceil(input.content.length / 4);

  // ─── Step 5: Tag auto-generation (§4.2 Step 5) ───────────────
  let finalTags = tags;
  let tagsSource = 'agent';
  if (tags.length === 0) {
    const autoTags = generateAutoTags(db, input.content);
    finalTags = autoTags.tags;
    tagsSource = autoTags.source;
  }

  // ─── Step 6: Compact summary generation (§4.2 Step 6, CP-026) ─
  const summary = chooseCompactSummary(input.content, input.compact_summary);
  const compactSummary = summary.summary;
  const summarySource = summary.source;

  // ─── Step 7: Compute content_hash (§4.2 Step 7) ──────────────
  const normalized = normalizeForHashing(input.content);
  const contentHash = await computeSHA256(normalized);

  // ─── Step 8: Check for exact hash match (hash-first AUDN) ────
  const hashMatch = db.query<{ id: number; entry_id: string; title: string | null; version: number; type: string }, [string]>(
    `SELECT id, entry_id, title, version, type FROM state_entries
     WHERE content_hash = ? AND invalid_at IS NULL LIMIT 1`
  ).get(contentHash);

  if (hashMatch && !input.skip_audn) {
    assertActiveEntryType(hashMatch.type);
    // REINFORCE existing entry without computing embedding (HM-02-002)
    samsDebug.info('write', 'Write pipeline result', { action: 'REINFORCE', entryId: hashMatch.entry_id, type: input.type, title: (title ?? '').substring(0, 60) });
    const reinforced = reinforceEntry(db, hashMatch.id, hashMatch.entry_id, hashMatch.title,
      hashMatch.version, 1.0, 'Exact content hash match (SHA-256)',
      actorType, actorId, directorSessionId, sessionContext);
    // CP-stm-128: nothing is stored; the result names the submitted links the stored entry lacks, holds with other
    // `checked`/`note`, or holds only as carried (a normalized-hash duplicate: ruling 6 of 2026-11-16; the stored text can
    // differ from the submitted text, so the marker is computed from the stored row's content).
    return placeLinksKey(reinforced, notStoredResult(db, links, hashMatch, 'the text matched this stored entry', contentHash));
  }

  // ─── Step 9: Generate embedding (BEFORE transaction!) ─────────
  const knownUnavailability = (): SemanticUnavailableInfo | undefined => getSemanticUnavailableInfo()
    ?? (embeddingProvider?.startRefusal ? { reason: 'broker_cannot_start', scope: 'local_project' }
      : embeddingProvider?.localUnavailable ? { reason: embeddingProvider.localUnavailable.reason, scope: 'local_project' }
        : embeddingProvider?.startup_detail ? { reason: 'broker_unavailable', scope: 'local_project' } : undefined);
  const meaningUnavailableAtCallStart = knownUnavailability();
  const embeddingCallStarted = performance.now();
  // Attribution and any miss belong to this document call, never a later connection.
  let produced: AttributedEmbedding = { vector: null, binding: null, attribution: null };
  // CP-stm-108: the state consumer's active family and its space's provider (today's path while nomic is active).
  const stateRoute = inlineRoute(db, 'state', embeddingProvider ?? null, options?.spaceResolver);
  if (embeddingProvider) {
    produced = await embedInline(stateRoute, input.content);
  }
  const embedding = produced.vector;
  // CP-stm-108 B2: the space is the producing provider's (the route's; on the legacy route that is embeddingProvider).
  const producer = stateRoute.provider ?? embeddingProvider;

  // ─── Step 10: AUDN similarity check (§4.3) ───────────────────
  const audnDecision = checkAUDN(db, input.content, contentHash, embedding, {
    skipAudn: input.skip_audn,
    type: input.type,
    section,
    vectorSpace: spaceFromAttribution(produced.attribution, producer?.dimensions, producer?.modelId),
    mode: producer?.embeddingMode ?? 'gpu',
  });
  const semanticUnavailable = knownUnavailability() ?? meaningUnavailableAtCallStart;
  const duplicateNotes = {
    ...(audnDecision.duplicate_check ? { duplicate_check: audnDecision.duplicate_check } : {}),
    ...(audnDecision.duplicate_check && semanticUnavailable ? { semantic_unavailable: semanticUnavailable } : {}),
    ...(audnDecision.duplicate_check && produced.miss && !meaningUnavailableAtCallStart ? {
      meaning_skipped: { reason: 'query_embedding_missed' as const, detail: produced.miss },
    } : {}),
  };
  if (audnDecision.duplicate_check && produced.miss && !meaningUnavailableAtCallStart) {
    recordQueryEmbeddingMiss('audn', produced.miss, performance.now() - embeddingCallStarted);
  }

  // ─── Step 11: Handle AUDN decision ───────────────────────────
  if (audnDecision.action === 'REINFORCE') {
    samsDebug.info('write', 'Write pipeline result', { action: 'REINFORCE', entryId: audnDecision.matchedEntryEntryId, type: input.type, title: (title ?? '').substring(0, 60) });
    const reinforced = reinforceEntry(db, audnDecision.matchedEntryId!, audnDecision.matchedEntryEntryId!,
      audnDecision.matchedEntryTitle, audnDecision.matchedEntryVersion!,
      audnDecision.similarity ?? 1.0, audnDecision.reason,
      actorType, actorId, directorSessionId, sessionContext);
    // A hash match found here (a duplicate stored during the embedding wait) is a hash duplicate too; the stored row's
    // content_hash, not this decision's reason text, tells the two kinds of REINFORCE apart.
    const notStored = notStoredResult(db, links, { id: audnDecision.matchedEntryId!, entry_id: audnDecision.matchedEntryEntryId! },
      'the text matched this stored entry', contentHash);
    return { ...placeLinksKey(reinforced, notStored), ...duplicateNotes };
  }

  if (audnDecision.action === 'MERGE_SUGGESTED') {
    samsDebug.info('write', 'Write pipeline result', { action: 'MERGE_SUGGESTED', entryId: audnDecision.matchedEntryEntryId, type: input.type, title: (title ?? '').substring(0, 60) });
    samsDebug.debug('write', 'AUDN merge suggested', { matchedId: audnDecision.matchedEntryEntryId, similarity: audnDecision.similarity });
    // Log NO_OP in audit, return suggestion to agent (§4.3 AUDN Action Mapping)
    logAudit(db, 'NO_OP', null, input.content, null,
      audnDecision.similarity, audnDecision.reason,
      actorType, actorId, directorSessionId);

    const suggested: WriteOutput = {
      entry_id: '', // No entry created
      action: 'MERGE_SUGGESTED',
      ...duplicateNotes,
      similar_entries: audnDecision.similar_entries,
      similar_entry: {
        entry_id: audnDecision.matchedEntryEntryId!,
        title: audnDecision.matchedEntryTitle,
        similarity: audnDecision.similarity!,
        version: audnDecision.matchedEntryVersion!,
      },
    };
    // CP-stm-128: nothing is stored; the result names the submitted links the suggested entry lacks or holds with other
    // `checked`/`note`. A link it holds only as carried counts as held here: the texts differ (ruling 6 is for hash duplicates).
    return placeLinksKey(suggested, notStoredResult(db, links,
      { id: audnDecision.matchedEntryId!, entry_id: audnDecision.matchedEntryEntryId! }, 'a merge with this entry was suggested'));
  }

  // ─── Step 12-14: CREATE new entry in transaction ──────────────
  // Determine embedding_status for the new entry
  const embeddingStatus = 'pending';

  // Build metadata JSON
  const metadata: Record<string, any> = {
    tags_source: tagsSource,
    compact_summary_source: summarySource,
  };

  if (input.migration_source !== undefined) {
    metadata.migration_source = input.migration_source;
  }

  // Cross-project metadata is an internal routing result, never caller input.
  const crossProjectRouting = options?.crossProjectRouting;
  if (crossProjectRouting) {
    if (crossProjectRouting.sourceProjectId) {
      metadata.source_project_id = crossProjectRouting.sourceProjectId;
    }
    if (crossProjectRouting.sourceExecutorSessionId) {
      metadata.source_executor_session_id = crossProjectRouting.sourceExecutorSessionId;
    }
    if (crossProjectRouting.sourceSessionIndex !== null) {
      metadata.source_session_index = crossProjectRouting.sourceSessionIndex;
    }
    metadata.cross_project = true;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    // Step 3: Generate entry_id atomically within transaction (§4.2 Step 3)
    // Single UPDATE...RETURNING for consistency with supersede/merge (FIX-L-ENTRY-ID)
    const seqRow = db.query<{ value: string }, []>(
      `UPDATE project_meta SET value = CAST(value AS INTEGER) + 1, modified_at = datetime('now')
       WHERE key = 'entry_sequence' RETURNING CAST(value AS INTEGER) as value`
    ).get();

    if (!seqRow) {
      throw new Error('Failed to increment entry_sequence in project_meta');
    }
    const newSeq = parseInt(seqRow.value, 10);

    // Get project UUID for entry ID (CP-028.07 — UUID-based identity)
    const uuidRow = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_uuid'`
    ).get();
    // Fallback to project_id for pre-migration databases
    const projectIdentity = uuidRow?.value
      ?? db.query<{ value: string }, []>(`SELECT value FROM project_meta WHERE key = 'project_id'`).get()?.value
      ?? 'unknown';
    const entryId = `${projectIdentity}:${newSeq}`;
    // CP-stm-128: the links this entry is created with, given for its text.
    let linkPlan = noLinksPlan();
    if (links.mode !== 'none') {
      refuseLinkToNewNumber(links, ownProject, newSeq);
      linkPlan = planLinks({ request: links, base: [], dropped: [], marker: contentMarker(input.content), now: linkClock(), reportCarried: false });
    }
    const linkColumn = linkPlan.value !== null ? ', links' : '';

    // Foreign writes observe the target clock inside this transaction. Local and
    // self-targeted writes retain the caller's number, including resumed sessions.
    const sessionIndex = crossProjectRouting?.isForeignProject
      ? readSessionCounter(db)
      : crossProjectRouting ? crossProjectRouting.sourceSessionIndex : sessionContext?.session_index ?? null;

    // INSERT into state_entries
    const insertStmt = db.prepare(
      `INSERT INTO state_entries (
        entry_id, type, section, title, content, compact_summary, estimated_tokens,
        valid_at, invalid_at, expired_at,
        executor_session_id, director_session_id,
        actor_type, actor_id,
        subject_type, subject_id,
        epistemic_status, foundational, confidence, confidence_source,
        merge_generation, injection_priority, version,
        supersedes_id, supersession_reason,
        times_derived, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_session_index,
        preserve_until, tags, triggers, content_hash, embedding_status, metadata${linkColumn}
      ) VALUES (
        $entry_id, $type, $section, $title, $content, $compact_summary, $estimated_tokens,
        $valid_at, NULL, NULL,
        $executor_session_id, $director_session_id,
        $actor_type, $actor_id,
        $subject_type, $subject_id,
        $epistemic_status, $foundational, $confidence, $confidence_source,
        0, $injection_priority, 1,
        NULL, NULL,
        1, 0.5, 1.0,
        0, 0.0, 0,
        $created_session_index,
        $preserve_until, $tags, $triggers, $content_hash, $embedding_status, $metadata${linkColumn ? ', $links' : ''}
      )`
    );
    // Finalized at once: an unfinalized statement keeps a closed connection's file open until garbage collection.
    try { insertStmt.run({
      $entry_id: entryId,
      $type: input.type,
      $section: section,
      $title: title,
      $content: input.content,
      $compact_summary: compactSummary,
      $estimated_tokens: estimatedTokens,
      $valid_at: validAt,
      $executor_session_id: executorSessionId,
      $director_session_id: directorSessionId,
      $actor_type: actorType,
      $actor_id: actorId,
      $subject_type: input.subject_type ?? null,
      $subject_id: input.subject_id ?? null,
      $epistemic_status: epistemicStatus,
      $foundational: foundational,
      $confidence: confidence,
      $confidence_source: confidenceSource,
      $injection_priority: injectionPriority,
      $created_session_index: sessionIndex,
      $preserve_until: preserveUntil,
      $tags: finalTags.length > 0 ? JSON.stringify(finalTags) : null,
      $triggers: triggers ? JSON.stringify(triggers) : null,
      $content_hash: contentHash,
      $embedding_status: embeddingStatus,
      $metadata: JSON.stringify(metadata),
      ...(linkPlan.value !== null ? { $links: linkPlan.value } : {}),
    }); } finally { insertStmt.finalize(); }

    const idRow = db.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get();
    if (!idRow) {
      throw new Error('INSERT into state_entries failed');
    }
    const newId = idRow.id;

    // INSERT state_history record (action='WRITE'); CP-stm-091 C1: its time is read after the INSERT.
    const creationRow = db.run(
      `INSERT INTO state_history (state_entry_id, action, sequence_number, field_changed, new_value, actor_type, actor_id, session_id, created_at)
       VALUES (?, 'WRITE', 1, 'content', ?, ?, ?, ?, ?)`,
      [newId, input.content, actorType, actorId, directorSessionId, journalTimestamp(db)]
    );
    // CP-stm-104: the creation row is its own write.
    stampWriteId(db, [creationRow.lastInsertRowid]);

    if (sourceId !== null) {
      db.run(
        `INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
         VALUES (?, ?, ?, 'primary')`,
        [newId, sourceId, directorSessionId]
      );
    }

    // INSERT write_audit_log
    logAudit(db, 'CREATE', newId, input.content, null,
      null, 'New entry created via sams_write pipeline',
      actorType, actorId, directorSessionId);

    const stored = storeStateInline(db, stateRoute, { rowid: newId, sourceText: input.content, produced, path: 'scalar' });
    if (stored && !stored.stored && stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
      db.run("UPDATE state_entries SET embedding_status='pending' WHERE id=?", [newId]);
    }
    // New rows already are pending. A caller's complete write after this store would
    // trigger-delete its freshly installed provenance.
    const embeddingNote = pendingEmbeddingNote(db, embeddingProvider, stored,
      meaningUnavailableAtCallStart ? { ...produced, miss: undefined } : produced);

    // CP-stm-087 S02: this statement's own new row joins the word-coverage store (savepoint-isolated;
    // the source row and its pending marker commit even if this derived step fails).
    maintainWrittenCoverage(db, [newId]);

    // CP-027: Increment backup_change_counter for change detection
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    db.exec('COMMIT');

    samsDebug.info('write', 'Write pipeline result', { action: 'CREATE', entryId, type: input.type, title: (title ?? '').substring(0, 60) });

    return placeLinksKey<WriteOutput>({
      entry_id: entryId,
      action: 'CREATE',
      similar_entry: null,
      compact_summary_status: summary.status,
      warnings: summary.warnings,
      ...(embeddingNote ? { embedding: embeddingNote } : {}),
      ...duplicateNotes,
    }, finishLinks(linkPlan, undefined, { entry_id: entryId, version: 1 })); // a create lists no linking entries (§3.3)
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Handle REINFORCE: update existing entry's times_derived and confidence (§4.2 Step 11).
 */
function reinforceEntry(
  db: Database,
  matchedId: number,
  matchedEntryId: string,
  matchedTitle: string | null,
  matchedVersion: number,
  similarity: number,
  reason: string,
  actorType: string,
  actorId: string | null,
  sessionId: string | null,
  sessionContext?: SessionContext,
): WriteOutput {
  db.exec('BEGIN IMMEDIATE');
  try {
    // Update existing entry: times_derived +1 and confidence REINFORCE: new = old + (1-old) × 0.15
    // (confidence is a live search input). CP-stm-090 A-W1/B-L1: storage_strength, access_count and
    // last_accessed_at are no longer changed.
    // CP-stm-091 C4: confidence and confidence_source changes are journaled (times_derived is a counter, not journaled).
    const before = readJournalImage(db, matchedId);
    db.run(
      `UPDATE state_entries
       SET times_derived = times_derived + 1,
           confidence = confidence + (1.0 - confidence) * ?,
           confidence_source = 'bayesian'
       WHERE id = ?`,
      [CONFIDENCE_REINFORCE_RATE, matchedId]
    );
    const after = readJournalImage(db, matchedId);
    if (before && after) {
      journalImageChanges(db, {
        stateEntryId: matchedId, before, after, at: journalTimestamp(db),
        reason, actorType, actorId, sessionId,
      });
    }

    // Log REINFORCE in write_audit_log
    logAudit(db, 'REINFORCE', matchedId, null, null,
      similarity, reason, actorType, actorId, sessionId);

    // CP-027: Increment backup_change_counter for change detection
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    db.exec('COMMIT');

    return {
      entry_id: matchedEntryId,
      action: 'REINFORCE',
      similar_entry: {
        entry_id: matchedEntryId,
        title: matchedTitle,
        similarity,
        version: matchedVersion,
      },
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Log an entry to write_audit_log (APPEND-ONLY).
 */
function logAudit(
  db: Database,
  action: string,
  targetEntryId: number | null,
  proposedContent: string | null,
  existingContent: string | null,
  similarityScore: number | null,
  decisionReason: string,
  actorType: string,
  actorId: string | null,
  sessionId: string | null,
): void {
  db.run(
    `INSERT INTO write_audit_log (
      action, target_state_entry_id, proposed_content, existing_content,
      similarity_score, decision_reason, actor_type, actor_id, session_id,
      processing_tier
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rule_based')`,
    [action, targetEntryId, proposedContent, existingContent,
     similarityScore, decisionReason, actorType, actorId, sessionId]
  );
}

/**
 * Derive foundational flag from type (§4.4).
 */
function deriveFoundational(type: EntryType | string): 0 | 1 {
  return (type === 'constraint' || type === 'project_state') ? 1 : 0;
}

type ReDeriveSource = 'explicit' | 'preserved' | 're-derived';

function normalizeFoundational(value: boolean | 0 | 1): 0 | 1 {
  return value ? 1 : 0;
}

/**
 * Resolve tier/foundational across type/section evolution.
 *
 * Precedence: explicit override > stored value differs from old derivation
 * (deliberate pin, preserve) > re-derive from new type/section.
 */
function rederiveTier(input: {
  oldType: EntryType | string;
  oldSection: string | null;
  newType: EntryType | string;
  newSection: string | null;
  storedInjectionPriority: InjectionPriority | string;
  storedFoundational: boolean | 0 | 1;
  explicitInjectionPriority?: InjectionPriority;
  explicitFoundational?: boolean | 0 | 1;
}): {
  injection_priority: InjectionPriority;
  injection_priority_source: ReDeriveSource;
  foundational: 0 | 1;
  foundational_source: ReDeriveSource;
} {
  const oldDerivedPriority = deriveInjectionPriority(input.oldType, input.oldSection ?? '');
  const newDerivedPriority = deriveInjectionPriority(input.newType, input.newSection ?? '');
  const storedPriority = input.storedInjectionPriority as InjectionPriority;

  let injectionPriority: InjectionPriority;
  let injectionPrioritySource: ReDeriveSource;
  if (input.explicitInjectionPriority !== undefined) {
    injectionPriority = input.explicitInjectionPriority;
    injectionPrioritySource = 'explicit';
  } else if (storedPriority !== oldDerivedPriority) {
    injectionPriority = storedPriority;
    injectionPrioritySource = 'preserved';
  } else {
    injectionPriority = newDerivedPriority;
    injectionPrioritySource = 're-derived';
  }

  const oldDerivedFoundational = deriveFoundational(input.oldType);
  const newDerivedFoundational = deriveFoundational(input.newType);
  const storedFoundational = normalizeFoundational(input.storedFoundational);

  let foundational: 0 | 1;
  let foundationalSource: ReDeriveSource;
  if (input.explicitFoundational !== undefined) {
    foundational = normalizeFoundational(input.explicitFoundational);
    foundationalSource = 'explicit';
  } else if (storedFoundational !== oldDerivedFoundational) {
    foundational = storedFoundational;
    foundationalSource = 'preserved';
  } else {
    foundational = newDerivedFoundational;
    foundationalSource = 're-derived';
  }

  return {
    injection_priority: injectionPriority,
    injection_priority_source: injectionPrioritySource,
    foundational,
    foundational_source: foundationalSource,
  };
}

/**
 * Derive section from type (§4.4).
 */
function deriveSection(type: string): string {
  const map: Record<string, string> = {
    project_state: 'project-state',
    working_model: 'working-model',
    decision: 'decisions',
    constraint: 'constraints',
    agent_state: 'agent-state',
    todo: 'todos',
    observation: 'observations',
    guide: 'guides',
  };
  return map[type] ?? type;
}

/**
 * Derive title from first line of content, truncated to 120 chars (§4.4).
 */
function deriveTitle(content: string): string {
  const firstLine = content.split('\n')[0].trim();
  return firstLine.length > 120 ? firstLine.substring(0, 120) : firstLine;
}

/**
 * Auto-assign injection_priority based on type and section (§4.4).
 */
function deriveInjectionPriority(type: EntryType | string, section: string): InjectionPriority {
  if (type === 'constraint') return 'ALWAYS_LOADED';
  if (type === 'working_model' && section === 'summary') return 'ALWAYS_LOADED';
  if (type === 'project_state' && section === 'active_context') return 'ALWAYS_LOADED';
  return 'SEARCH_AVAILABLE';
}

/**
 * Generate auto-tags from content (§4.2 Step 5).
 * - For projects with ≥20 entries: TF-IDF (fts5vocab 'col' mode)
 * - For projects with <20 entries: frequency-based top terms
 */
function generateAutoTags(db: Database, content: string): { tags: string[]; source: string } {
  const activeTypePlaceholders = ENTRY_TYPES.map(() => '?').join(', ');

  // Count current entries
  const countRow = db.query<{ cnt: number }, any[]>(
    `SELECT COUNT(*) as cnt FROM state_entries
     WHERE invalid_at IS NULL AND type IN (${activeTypePlaceholders})`
  ).get(...ENTRY_TYPES);
  const totalEntries = countRow?.cnt ?? 0;

  // Tokenize content
  const words = content.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2);

  // Remove common stop words
  const stopWords = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was',
    'has', 'have', 'had', 'will', 'can', 'not', 'but', 'its', 'been',
    'would', 'could', 'should', 'which', 'their', 'about', 'into',
    'more', 'than', 'also', 'each', 'other', 'were', 'they', 'does',
  ]);

  const terms = words.filter(w => !stopWords.has(w));
  if (terms.length === 0) return { tags: [], source: 'auto_frequency' };

  // Count term frequencies in this content
  const termFreqs = new Map<string, number>();
  for (const term of terms) {
    termFreqs.set(term, (termFreqs.get(term) || 0) + 1);
  }

  if (totalEntries >= 20) {
    // TF-IDF using fts5vocab (HM-02-007)
    try {
      const scored: { term: string; score: number }[] = [];
      for (const [term, freq] of termFreqs) {
        const tf = freq / terms.length;
        // Stem the term to match FTS5's porter ascii tokenizer before vocab lookup.
        // state_entries_fts_vocab stores stemmed forms; unstemmed lookups always miss.
        const stemmedTerm = porterStem(term);
        // Count active matching content documents from the source rows. The global
        // fts5vocab aggregate includes physically retained inactive types.
        const dfRow = db.query<{ doc: number }, any[]>(
          `SELECT COUNT(DISTINCT se.id) AS doc
           FROM state_entries_fts
           JOIN state_entries se ON se.id = state_entries_fts.rowid
           WHERE state_entries_fts MATCH ?
             AND se.invalid_at IS NULL
             AND se.type IN (${activeTypePlaceholders})`
        ).get(`content : ${stemmedTerm}`, ...ENTRY_TYPES);
        const df = dfRow?.doc ?? 0;
        const idf = Math.log(totalEntries / Math.max(df, 1));
        scored.push({ term, score: tf * idf });
      }
      scored.sort((a, b) => b.score - a.score);
      return {
        tags: scored.slice(0, 3).map(s => s.term),
        source: 'auto_tfidf',
      };
    } catch {
      // Fall through to frequency-based
    }
  }

  // Frequency-based: top 3 most frequent non-stopword terms
  const sorted = [...termFreqs.entries()].sort((a, b) => b[1] - a[1]);
  return {
    tags: sorted.slice(0, 3).map(([term]) => term),
    source: 'auto_frequency',
  };
}

/**
 * Explain why an agent-provided compact_summary would be rejected (CP-057).
 * Keep in sync with validateCompactSummary.
 */
export function compactSummaryRejectionReason(summary: string | undefined, contentLength: number): string | null {
  if (!summary || summary.trim().length < COMPACT_SUMMARY_MIN_CHARS) {
    return `compact_summary too short (min ${COMPACT_SUMMARY_MIN_CHARS} chars)`;
  }
  const trimmed = summary.trim();
  if (trimmed.length > COMPACT_SUMMARY_MAX_CHARS) {
    return `compact_summary is ${trimmed.length} characters; the limit is 600. It was not stored or shortened.`;
  }
  if (trimmed.length >= contentLength) {
    return `compact_summary must be shorter than the entry content (${contentLength} chars)`;
  }
  return null;
}

/**
 * Validate agent-provided compact_summary (CP-026).
 * Returns cleaned string or null (triggers keep-existing or extractive fallback).
 * Exported for use by write/tools.ts update path.
 */
export function validateCompactSummary(summary: string | undefined, contentLength: number): string | null {
  if (compactSummaryRejectionReason(summary, contentLength)) return null;
  return summary!.trim();
}

/** Shared creation-time summary disposition; never alter rejected authored text. */
export function chooseCompactSummary(content: string, supplied?: string): {
  summary: string; source: 'content_passthrough' | 'agent_generated' | 'extractive';
  status: 'content_passthrough' | 'agent_generated' | 'pending'; warnings?: string[];
} {
  if (Math.ceil(content.length / 4) <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS) {
    return { summary: content, source: 'content_passthrough', status: 'content_passthrough',
      warnings: supplied === undefined ? undefined : ['compact_summary not stored: the entry is short enough to be its own summary.'] };
  }
  const valid = validateCompactSummary(supplied, content.length);
  if (valid !== null) return { summary: valid, source: 'agent_generated', status: 'agent_generated' };
  return { summary: generateCompactSummary(content), source: 'extractive', status: 'pending',
    warnings: supplied === undefined ? undefined
      : [`compact_summary not stored: ${compactSummaryRejectionReason(supplied, content.length)} SAMS stored an extract awaiting an agent summary.`] };
}

/**
 * Generate compact_summary via extractive summarization (§4.2 Step 6).
 * Extract first N complete sentences, up to ~100 words.
 * If content ≤ 100 words, return full content.
 */
function generateCompactSummary(content: string): string {
  const words = content.split(/\s+/);
  if (words.length <= 100) return content;

  // Offsets preserve punctuation inside tokens and meaningful whitespace. A boundary is
  // sentence punctuation followed by whitespace/end, not a dot inside a version or filename.
  const boundaries = [...content.matchAll(/[.!?]+(?=\s|$)/g)];
  if (!boundaries.length) return content;
  let end = 0;
  let wordCount = 0;
  for (const boundary of boundaries) {
    const nextEnd = boundary.index! + boundary[0].length;
    const sentence = content.slice(end, nextEnd);
    const sentenceWords = sentence.trim().split(/\s+/).length;
    if (wordCount + sentenceWords > 100 && end > 0) break;
    end = nextEnd;
    wordCount += sentenceWords;
  }
  return content.slice(0, end);
}

/**
 * Compute SHA-256 hash of a string using the Bun crypto API.
 */
async function computeSHA256(text: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(text);
  return hasher.digest('hex');
}

// Export internals for testing
export {
  deriveSection,
  deriveTitle,
  deriveFoundational,
  deriveInjectionPriority,
  rederiveTier,
  generateAutoTags,
  generateCompactSummary,
  computeSHA256,
};
