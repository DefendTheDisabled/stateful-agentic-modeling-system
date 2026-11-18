/**
 * Module 2 — Write Path Tools (§4.1)
 * sams_write, sams_update, sams_supersede, sams_merge
 *
 * ⚠ embedDocument() MUST complete BEFORE BEGIN IMMEDIATE transaction (HM-02-001)
 * ⚠ Supersession halves confidence (§7.2, §7.4.1)
 * ⚠ sams_merge coherence check — cosine ≥ 0.70 among ALL source pairs (§4.1)
 * ⚠ preserve_until and always-loaded sources remain protected from merging
 */

import { Database } from 'bun:sqlite';
import type {
  WriteInput, WriteOutput,
  UpdateInput, UpdateOutput,
  SupersedeInput, SupersedeOutput,
  MergeInput, MergeOutput,
  EmbeddingProvider,
  SessionContext,
  InjectionPriority,
  AttributedEmbedding,
  WriteEmbeddingNote,
  ContentEditReceipt,
} from '../types.js';
import { assertActiveEntryType } from '../types.js';
import { applyContentEdits } from './content-edits.js';
import { storeVector, getEligibleVectors } from '../embedding/vector-space.js';
import { activeReadSpace, consumerReadTable, readerCalibration } from '../embedding/space-readers.js';
import { embedInline, inlineRoute, storeStateInline } from './embedding-route.js';
import {
  MERGE_COHERENCE_THRESHOLD,
  CONFIDENCE_CONTRADICTION_FACTOR,
  CONFIDENCE_MERGE_PENALTY,
  STORAGE_STRENGTH_CAP,
  COMPACT_SUMMARY_PASSTHROUGH_TOKENS,
} from '../constants.js';
import {
  VersionConflictError,
  ValidationError,
  EntrySupersededError,
  ProtectedEntryError,
  SAMSError,
} from '../errors.js';
import { cosineSimilarity } from '../utils/math.js';
import { normalizeForHashing } from '../injection/anti-feedback.js';
import { processWritePipeline, computeSHA256, deriveInjectionPriority, validateCompactSummary, compactSummaryRejectionReason, rederiveTier, pendingEmbeddingNote, chooseCompactSummary, generateCompactSummary } from './pipeline.js';
import { parseMigrationSource } from './migration-source.js';
import {
  resolveTargetProject, acquireTargetDb, createCrossProjectNotification, ownFederationBinding, type OwnBindingFact,
  type TargetDbLease,
} from '../core/federation.js';

/** The cross-project target connections one write call holds. Each write function declares one with `using` as its first
 * statement, so the call's leases are released when its body exits (after its last await, on return or throw) and the
 * last holder closes the target's file (acquireTargetDb). Every use of a target connection, post-commit reads included,
 * is inside that body. */
class TargetHold implements Disposable {
  readonly #leases: TargetDbLease[] = [];
  open(dbPath: string, source?: Database | null): Database {
    const lease = acquireTargetDb(dbPath, source);
    this.#leases.push(lease);
    return lease.db;
  }
  [Symbol.dispose](): void {
    for (const lease of this.#leases.splice(0)) lease.release();
  }
}

/** CP-stm-094 A6: a refused optional cross-project notification, reported beside the committed write. */
function notificationRefusedWarning(fact: OwnBindingFact): string {
  return 'Cross-project notification not sent (FEDERATION_REGISTRATION_REQUIRED): this window has not confirmed an active federation'
    + ` registration for this project at this path (${fact === 'unknown' ? 'registration unreadable' : 'no active registration'}).`
    + ' The entry change itself is committed.';
}
import { samsDebug } from '../core/debug.js';
import { maintainWrittenCoverage, lexicalTextChanged } from './search-coverage-maintenance.js';
import { requireEntryId } from '../read/tools.js';
import { findReplacement } from '../core/replacement.js';
import { readSessionCounter } from '../core/session-clock.js';
import { readJournalImage, journalTimestamp, journalImageChanges, stampWriteId, RETIREMENT_FIELD_ORDER, type JournalImage } from './history.js';
import { contentMarker, entryNumber, finishLinks, linkClock, linkedFrom, mergeUnion, noLinksPlan, parseLinkRequest, parseStoredLinks,
  placeLinksKey, planLinks, readStoredLinks, requireLinksColumn, resolveLinkRequest, type LinkPlan, type RemovedWhy,
  type StoredLink } from '../core/entry-links.js';
import { ownProjectForms } from '../core/citations.js';


// ─── Row types ────────────────────────────────────────────────

interface EntryRow {
  id: number;
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  version: number;
  invalid_at: string | null;
  valid_at: string | null;
  supersedes_id: number | null;
  confidence: number;
  confidence_source: string;
  epistemic_status: string;
  subject_type: string | null;
  subject_id: string | null;
  tags: string | null;
  triggers: string | null;
  injection_priority: InjectionPriority;
  foundational: 0 | 1;
  merge_generation: number;
  created_at: string;
  preserve_until: string | null;
  storage_strength: number;
  access_count: number;
  compact_summary: string | null;
  metadata: string | null;
}

// ─── CP-stm-096 content edits: shared write-path pieces ──────

/** P11: edits whose result equals the stored text. */
const CONTENT_EDITS_UNCHANGED_WARNING = 'content_edits left the text unchanged';
/** P10: the audit row records that edits were used; empty for writes without edits. */
function contentEditsAuditSuffix(receipt: ContentEditReceipt | undefined): string {
  return receipt ? ` (${receipt.applied} content edits)` : '';
}

// ─── sams_write ─────────────────────────────────────────────

/**
 * Create a new state entry with AUDN similarity check (§4.1).
 * CP-017: Supports cross-project writes via target_project parameter.
 * Wraps processWritePipeline.
 *
 * @param federationDb Optional federation DB for cross-project resolution
 * @param currentProjectId Current project ID for provenance metadata
 */
export async function writeEntry(
  db: Database,
  input: WriteInput,
  embeddingProvider: EmbeddingProvider | null,
  sessionContext?: SessionContext,
  federationDb?: Database | null,
  currentProjectId?: string,
): Promise<WriteOutput> {
  using hold = new TargetHold();
  const migrationSource = parseMigrationSource(input.migration_source);

  // A legacy private carrier is not part of WriteInput and is never trusted.
  // If a direct/local caller supplies it anyway, remove it without invoking a
  // possible accessor before the input reaches any shared pipeline consumer.
  if (Object.prototype.hasOwnProperty.call(input, '_crossProjectMetadata')) {
    const descriptors = Object.getOwnPropertyDescriptors(input);
    delete descriptors._crossProjectMetadata;
    input = Object.defineProperties({}, descriptors) as WriteInput;
  }
  if (migrationSource !== undefined) {
    input = { ...input, migration_source: migrationSource };
  }
  let targetDb = db;
  let targetProjectId: string | undefined;
  let crossProjectRouting: {
    sourceProjectId?: string;
    sourceExecutorSessionId?: string;
    sourceSessionIndex: number | null;
    isForeignProject: boolean;
  } | undefined;

  // Cross-project write (§8.5, CP-017)
  if (input.target_project) {
    if (!federationDb) {
      throw new SAMSError('FEDERATION_UNAVAILABLE', 'Federation unavailable — cannot resolve target project');
    }
    const target = resolveTargetProject(federationDb, input.target_project);
    if (!target) {
      throw new SAMSError('TARGET_NOT_FOUND', `Target project not found: ${input.target_project}`);
    }
    targetProjectId = target.projectId;
    targetDb = hold.open(target.dbPath, federationDb);

    // Build system-owned routing data only after genuine target resolution.
    // It travels outside WriteInput so caller fields can never impersonate it.
    crossProjectRouting = {
      sourceProjectId: currentProjectId,
      sourceExecutorSessionId: sessionContext?.session_id,
      sourceSessionIndex: sessionContext?.session_index ?? null,
      isForeignProject: targetProjectId !== currentProjectId,
    };
  }

  const result = await processWritePipeline(
    targetDb,
    input,
    embeddingProvider,
    sessionContext,
    // CP-stm-128: the registry resolves link addresses that name another project.
    { ...(crossProjectRouting ? { crossProjectRouting } : {}), federationDb: federationDb ?? null },
  );
  samsDebug.info('write', 'sams_write executed', { entryId: result.entry_id, type: input.type, action: result.action });

  // Auto-notification for cross-project writes
  if (targetProjectId && federationDb && currentProjectId && result.action === 'CREATE') {
    // CP-stm-094 A6: the sender ID is an own-ID reference. Without a confirmed own registration
    // the optional notification is refused; the committed write stands and says so.
    const binding = crossProjectRouting!.isForeignProject ? ownFederationBinding(federationDb) : { allowed: true as const };
    if (!binding.allowed) {
      return { ...result, warnings: [...(result.warnings ?? []), notificationRefusedWarning(binding.fact)] };
    }
    try {
      if (crossProjectRouting!.isForeignProject) createCrossProjectNotification(
        federationDb,
        currentProjectId,
        targetProjectId,
        input.title ?? result.entry_id,
        result.entry_id,
        sessionContext?.agent_name ?? 'unknown',
        result.entry_id,  // Fix-5: pass source_entry_id for structured column
      );
    } catch (err) {
      // Even warning formatting or a broken sink cannot replace a committed write result.
      try {
        samsDebug.warn('write', 'Cross-project notification failed (non-fatal)', {
          operation: 'sams_write', sourceProjectId: currentProjectId, targetProjectId,
          entryId: result.entry_id, error: err instanceof Error ? err.message : String(err),
        });
      } catch { /* notification diagnostics are nonfatal too */ }
    }
  }

  return result;
}

// ─── sams_update ────────────────────────────────────────────

/**
 * Update fields on an existing entry with optimistic locking (§4.1).
 * CP-017: Supports cross-project writes via target_project parameter.
 *
 * @param federationDb Optional federation DB for cross-project resolution
 */
export async function updateEntry(
  db: Database,
  input: UpdateInput,
  embeddingProvider: EmbeddingProvider | null,
  sessionContext?: SessionContext,
  federationDb?: Database | null,
): Promise<UpdateOutput> {
  using hold = new TargetHold();
  // Cross-project resolution (§8.5, CP-017)
  const sourceDb = db; // Preserve source project DB for notifications (CP-028.11)
  let targetDb = db;
  let targetProjectId: string | undefined;
  if (input.target_project) {
    if (!federationDb) {
      throw new SAMSError('FEDERATION_UNAVAILABLE', 'Federation unavailable — cannot resolve target project');
    }
    const target = resolveTargetProject(federationDb, input.target_project);
    if (!target) {
      throw new SAMSError('TARGET_NOT_FOUND', `Target project not found: ${input.target_project}`);
    }
    targetProjectId = target.projectId;
    targetDb = hold.open(target.dbPath, federationDb);
    db = targetDb;
  }
  // Validate required fields
  if (!input.entry_id) {
    throw new ValidationError('entry_id is required', 'entry_id');
  }
  if (input.version === undefined || input.version === null) {
    throw new ValidationError('version is required for optimistic locking', 'version');
  }
  // CP-stm-096 P3: exactly one text form per call; a form is given when its argument is not undefined.
  if (input.content_edits !== undefined && input.content !== undefined) {
    throw new ValidationError('give either content or content_edits, not both', 'content_edits');
  }

  input = { ...input, entry_id: requireEntryId(db, input.entry_id, 'entry_id', input.target_project) };
  // CP-stm-128: format rules and the registry lookup now; resolution against the links held waits for the transaction.
  const linkRequest = parseLinkRequest(input, { db, federationDb, allowChange: true });
  requireLinksColumn(db, linkRequest);
  // Look up entry
  const entry = db.query<EntryRow, [string]>(
    `SELECT id, entry_id, type, section, title, content, version, invalid_at,
            supersedes_id, confidence, confidence_source, epistemic_status,
            subject_type, subject_id, tags, triggers, injection_priority,
            foundational, merge_generation, created_at, preserve_until,
            storage_strength, access_count, compact_summary, metadata, valid_at
     FROM state_entries WHERE entry_id = ?`
  ).get(input.entry_id);

  if (!entry) {
    throw new ValidationError(`Entry not found: ${input.entry_id}`, 'entry_id');
  }

  assertActiveEntryType(entry.type, 'entry_id');

  // Check for superseded entry
  if (entry.invalid_at !== null) {
    const replacement = findReplacement(db, entry.id).immediate;
    throw new EntrySupersededError(entry.entry_id, replacement?.entry_id ?? null, replacement?.via ?? null);
  }

  // Optimistic locking: version must match
  if (entry.version !== input.version) {
    throw new VersionConflictError(input.entry_id, input.version, entry.version);
  }

  const warnings: string[] = [];
  // CP-stm-096 C3/P4: splice the edits into the text read at the checked version. The in-transaction guard below
  // refuses the write if that version is no longer current, so the committed predecessor is the text spliced.
  // Everything after this point reads input.content, exactly as for the same complete text sent whole.
  let editReceipt: ContentEditReceipt | undefined;
  if (input.content_edits !== undefined) {
    const spliced = applyContentEdits(entry.content, input.content_edits, { entryId: input.entry_id, version: entry.version });
    input = { ...input, content: spliced.text };
    editReceipt = spliced.receipt;
    if (spliced.text === entry.content) warnings.push(CONTENT_EDITS_UNCHANGED_WARNING);
  }

  const typeChanged = input.type !== undefined && input.type !== entry.type;
  const sectionChanged = input.section !== undefined && input.section !== entry.section;
  const newType = input.type ?? entry.type;
  const newSection = input.section ?? entry.section;
  assertActiveEntryType(newType);
  if (typeChanged && !input.reason) {
    throw new ValidationError('reason is required when changing type', 'reason');
  }

  // Determine what fields are being changed
  const fieldsChanged: string[] = [];
  const setClauses: string[] = [];
  const params: any[] = [];

  // Helper to track field changes
  function trackChange(fieldName: string, newValue: any, oldValue: any, sqlCol?: string) {
    if (newValue !== undefined && newValue !== oldValue) {
      fieldsChanged.push(fieldName);
      setClauses.push(`${sqlCol ?? fieldName} = ?`);
      params.push(newValue);
    }
  }

  // Track all updatable fields
  trackChange('type', input.type, entry.type);
  trackChange('content', input.content, entry.content);
  trackChange('title', input.title, entry.title);
  trackChange('section', input.section, entry.section);
  if (input.tags !== undefined) {
    const newTags = JSON.stringify(input.tags);
    if (newTags !== entry.tags) {
      fieldsChanged.push('tags');
      setClauses.push('tags = ?');
      params.push(newTags);
    }
  }
  if (input.triggers !== undefined) {
    const newTriggers = JSON.stringify(input.triggers);
    if (newTriggers !== entry.triggers) {
      fieldsChanged.push('triggers');
      setClauses.push('triggers = ?');
      params.push(newTriggers);
    }
  }
  trackChange('subject_type', input.subject_type, entry.subject_type);
  trackChange('subject_id', input.subject_id, entry.subject_id);
  trackChange('epistemic_status', input.epistemic_status, entry.epistemic_status);
  trackChange('confidence', input.confidence, entry.confidence);
  trackChange('confidence_source', input.confidence_source, entry.confidence_source);
  const tier = rederiveTier({
    oldType: entry.type,
    oldSection: entry.section,
    newType,
    newSection,
    storedInjectionPriority: entry.injection_priority,
    storedFoundational: entry.foundational,
    explicitInjectionPriority: input.injection_priority,
    explicitFoundational: input.foundational,
  });

  if (input.injection_priority !== undefined || typeChanged || sectionChanged) {
    trackChange('injection_priority', tier.injection_priority, entry.injection_priority);
  }
  trackChange('preserve_until', input.preserve_until, entry.preserve_until);
  trackChange('valid_at', input.valid_at, entry.valid_at);
  if (input.foundational !== undefined || typeChanged) {
    trackChange('foundational', tier.foundational, entry.foundational);
  }

  // CP-stm-128: a links argument is decided inside the transaction, so it passes both no-change guards.
  if (fieldsChanged.length === 0 && input.compact_summary === undefined && linkRequest.mode === 'none') {
    // Nothing to change — return current state
    // Note: compact_summary-only updates (CP-026 Phase 2) bypass this guard
    // CP-stm-096: only edits can have pushed a warning by now, so calls without edits keep CP-060's pinned key set.
    return {
      entry_id: input.entry_id,
      version: entry.version,
      fields_changed: [],
      history_id: 0,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  // If content changed: re-hash, re-embed, handle compact_summary (CP-026)
  let newContentHash: string | null = null;
  let produced: AttributedEmbedding = { vector: null, binding: null, attribution: null };
  // CP-stm-108: the state consumer's active family and its space's provider (today's path while nomic is active).
  const stateRoute = inlineRoute(db, 'state', embeddingProvider ?? null);

  const contentChanged = input.content !== undefined && input.content !== entry.content;
  if (contentChanged) {
    const normalized = normalizeForHashing(input.content!);
    newContentHash = await computeSHA256(normalized);
    setClauses.push('content_hash = ?');
    params.push(newContentHash);

    // Re-compute estimated tokens
    setClauses.push('estimated_tokens = ?');
    params.push(Math.ceil(input.content!.length / 4));

    // Re-embed BEFORE transaction (HM-02-001)
    if (embeddingProvider) {
      produced = await embedInline(stateRoute, input.content!);
    }
  }

  // ─── compact_summary handling (CP-026: 5-case logic) ──────────
  const newContentLength = input.content?.length ?? entry.content.length;
  const newEstTokens = contentChanged ? Math.ceil(input.content!.length / 4) : Math.ceil(entry.content.length / 4);
  const existingMeta: Record<string, any> = JSON.parse(entry.metadata ?? '{}');

  if (contentChanged && newEstTokens <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS) {
    // Case 1: Content changed AND new content ≤ 50 tokens → passthrough
    setClauses.push('compact_summary = ?');
    params.push(input.content!);
    existingMeta.compact_summary_source = 'content_passthrough';
    setClauses.push('metadata = ?');
    params.push(JSON.stringify(existingMeta));
    if (input.compact_summary !== undefined) {
      const reason = compactSummaryRejectionReason(input.compact_summary, newContentLength);
      if (reason) warnings.push(`compact_summary not stored: ${reason} Content was updated; the short content is its own summary.`);
      else warnings.push('compact_summary not stored: the entry is short enough to be its own summary.');
    }
  } else if (contentChanged && newEstTokens > COMPACT_SUMMARY_PASSTHROUGH_TOKENS) {
    const validSummary = validateCompactSummary(input.compact_summary, newContentLength);
    if (validSummary) {
      // Case 2: Content changed + >50 tokens + valid agent compact_summary
      setClauses.push('compact_summary = ?');
      params.push(validSummary);
      existingMeta.compact_summary_source = 'agent_generated';
      setClauses.push('metadata = ?');
      params.push(JSON.stringify(existingMeta));
    } else {
      // Case 3: Content changed + >50 tokens + no valid agent compact_summary → extractive regen
      const compactSummary = generateCompactSummary(input.content!);
      setClauses.push('compact_summary = ?');
      params.push(compactSummary);
      existingMeta.compact_summary_source = 'extractive';
      setClauses.push('metadata = ?');
      params.push(JSON.stringify(existingMeta));
      if (input.compact_summary !== undefined) {
        warnings.push(`compact_summary not stored: ${compactSummaryRejectionReason(input.compact_summary, newContentLength)} Content was updated; SAMS generated an extractive summary pending an agent summary.`);
      }
    }
  } else if (!contentChanged && input.compact_summary !== undefined) {
    // Case 4: No content change, agent provides compact_summary
    const validSummary = validateCompactSummary(input.compact_summary, entry.content.length);
    if (validSummary) {
      fieldsChanged.push('compact_summary');
      setClauses.push('compact_summary = ?');
      params.push(validSummary);
      existingMeta.compact_summary_source = 'agent_generated';
      setClauses.push('metadata = ?');
      params.push(JSON.stringify(existingMeta));
    } else {
      const reason = compactSummaryRejectionReason(input.compact_summary, entry.content.length);
      warnings.push(`compact_summary not stored: ${reason} The previous summary is unchanged.`);
    }
  }
  // Case 5: Neither content nor compact_summary changes → no summary action

  // Second no-op guard: if compact_summary was provided but invalid (and no other changes), return early
  // This prevents version bumps on invalid compact_summary-only updates (CP-026 edge case)
  if (fieldsChanged.length === 0 && linkRequest.mode === 'none') {
    return {
      entry_id: input.entry_id,
      version: entry.version,
      fields_changed: [],
      history_id: 0,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

    // Always increment version and set modified_at explicitly
    // (explicit modified_at prevents the auto-update trigger from firing recursively
    // with FTS5 content-sync triggers — see state_entries_update_modified trigger)
    setClauses.push('version = version + 1');
    setClauses.push("modified_at = datetime('now')");

    // Actor attribution
    // Framework role never becomes the stored actor category (Decision 45, HM-01-010).
    const actorType = 'agent';
    const actorId = input.on_behalf_of_actor_id ?? sessionContext?.agent_name ?? 'unknown';
    const sessionId = input.on_behalf_of_session_id ?? sessionContext?.session_id ?? null;

  // ─── Transaction ──────────────────────────────────────────────
  db.exec('PRAGMA recursive_triggers = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    // Read old FTS values before update (for manual FTS5 sync)
    const ftsOld = db.query<{ id: number; title: string | null; content: string; section: string | null; tags: string | null; triggers: string | null }, [number]>(
      `SELECT id, title, content, section, tags, triggers FROM state_entries WHERE id = ?`
    ).get(entry.id)!;
    // CP-stm-091 C2: the old values come from this read inside the transaction, not from the pre-check read
    // made before the embedding wait (a REINFORCE can change confidence without bumping version).
    const before = readJournalImage(db, entry.id)!;

    // CP-stm-128 (ruling A): the links held are read here, inside the transaction, and the new set is computed from
    // them; the `links` clause joins the UPDATE only when the stored set changes.
    let linkPlan: LinkPlan | undefined;
    const held = linkRequest.mode !== 'none' || contentChanged ? parseStoredLinks(before.links ?? null, input.entry_id) : [];
    // An entry holding no links, given no link argument, has nothing to plan (no project lookup, no hash).
    if (linkRequest.mode !== 'none' || held.length > 0) {
      const resolved = resolveLinkRequest(linkRequest, { held, ownProject: ownProjectForms(db).canonical,
        selfNumbers: [entryNumber(entry.entry_id)], replacedNumbers: [] });
      linkPlan = planLinks({ request: resolved, base: held, dropped: [],
        marker: contentMarker(contentChanged ? input.content! : String(before.content)), now: linkClock(), reportCarried: contentChanged });
      if (linkRequest.mode !== 'none' && linkPlan.value !== (before.links ?? null)) {
        fieldsChanged.push('links');
        setClauses.push('links = ?');
        params.push(linkPlan.value);
      }
    }
    if (fieldsChanged.length === 0) {
      // Only a links argument that changes nothing stored (each link given again as it is): no write, version unchanged.
      const current = db.query<{ version: number; invalid_at: string | null }, [number]>(
        'SELECT version, invalid_at FROM state_entries WHERE id = ?').get(entry.id);
      if (!current || current.invalid_at !== null) {
        const replacement = findReplacement(db, entry.id).immediate;
        throw new EntrySupersededError(entry.entry_id, replacement?.entry_id ?? null, replacement?.via ?? null);
      }
      if (current.version !== input.version) throw new VersionConflictError(input.entry_id, input.version, current.version);
      db.exec('ROLLBACK');
      return placeLinksKey<UpdateOutput>({ entry_id: input.entry_id, version: entry.version, fields_changed: [], history_id: 0,
        ...(warnings.length ? { warnings } : {}) }, finishLinks(linkPlan, undefined, { entry_id: input.entry_id, version: entry.version }));
    }

    // CP-stm-128 (audit S1): true when the update's change list is exactly ['links']; an update that also supplies a
    // summary takes the ordinary path, even when the summary is unchanged. Then no column the full-text index reads is
    // set, its column-scoped update trigger (base DDL; migration 9) does not fire, and the index is left alone: no
    // trigger drop, no manual sync, no recreate. Every other update keeps the path below unchanged.
    const linksOnly = fieldsChanged.length === 1 && fieldsChanged[0] === 'links';

    // Temporarily disable FTS5 update trigger to avoid SQLITE_CORRUPT_VTAB
    // (bun:sqlite has known issues with FTS5 content-sync triggers on UPDATE)
    if (!linksOnly) db.exec('DROP TRIGGER IF EXISTS state_entries_fts_update');

    // UPDATE state_entries
    // CP-stm-089 G3: the version and currency are checked again inside the transaction. A row changed or retired
    // since the pre-check is refused with the pre-check's own error; the rollback restores the FTS trigger dropped above.
    // RETURNING counts only this statement's rows; bun:sqlite's `changes` also counts trigger and FTS shadow writes.
    const sql = `UPDATE state_entries SET ${setClauses.join(', ')} WHERE id = ? AND version = ? AND invalid_at IS NULL RETURNING id`;
    params.push(entry.id, input.version);
    const updated = db.query<{ id: number }, any[]>(sql).all(...params);
    if (updated.length !== 1) {
      const current = db.query<{ version: number; invalid_at: string | null }, [number]>(
        `SELECT version, invalid_at FROM state_entries WHERE id = ?`
      ).get(entry.id);
      if (!current || current.invalid_at !== null) {
        const replacement = findReplacement(db, entry.id).immediate;
        throw new EntrySupersededError(entry.entry_id, replacement?.entry_id ?? null, replacement?.via ?? null);
      }
      throw new VersionConflictError(input.entry_id, input.version, current.version);
    }

    // Manually sync FTS5: delete old, insert new (a links-only update set none of these columns: ftsNew is ftsOld)
    if (!linksOnly) db.run(
      `INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
       VALUES ('delete', ?, ?, ?, ?, ?, ?)`,
      [ftsOld.id, ftsOld.title, ftsOld.content, ftsOld.section, ftsOld.tags, ftsOld.triggers]
    );
    const ftsNew = linksOnly ? ftsOld : db.query<{ title: string | null; content: string; section: string | null; tags: string | null; triggers: string | null }, [number]>(
      `SELECT title, content, section, tags, triggers FROM state_entries WHERE id = ?`
    ).get(entry.id)!;
    if (!linksOnly) db.run(
      `INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [entry.id, ftsNew.title, ftsNew.content, ftsNew.section, ftsNew.tags, ftsNew.triggers]
    );

    // Recreate the trigger for future operations (its text, stored in sqlite_master, is unchanged)
    if (!linksOnly) db.exec(`
      CREATE TRIGGER IF NOT EXISTS state_entries_fts_update
      AFTER UPDATE OF title, content, section, tags, triggers ON state_entries BEGIN
        INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
        VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
        INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
        VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
      END
    `);

    // Get the new version
    const updatedRow = db.query<{ version: number }, [number]>(
      `SELECT version FROM state_entries WHERE id = ?`
    ).get(entry.id);
    const newVersion = updatedRow?.version ?? entry.version + 1;

    // CP-stm-091 C2: journal every journaled field whose stored value changed: the requested fields in request
    // order, then the summary and metadata a content edit rewrites. One timestamp for the whole write.
    const after = readJournalImage(db, entry.id)!;
    const at = journalTimestamp(db);
    const historyIds = journalImageChanges(db, {
      stateEntryId: entry.id, before, after, at,
      reason: input.reason ?? null,
      actorType, actorId, sessionId,
      order: fieldsChanged,
    });
    const historyId = historyIds[0] ?? 0;
    // fields_changed reports actual stored differences (DP5): the requested fields whose values changed, then
    // compact_summary whenever the stored summary changed. metadata is journaled but never reported.
    const differs = (field: string) => before[field as keyof JournalImage] !== after[field as keyof JournalImage];
    const reportedFields = fieldsChanged.filter(differs);
    if (!reportedFields.includes('compact_summary') && differs('compact_summary')) reportedFields.push('compact_summary');

    // INSERT write_audit_log
    db.run(
      `INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
       VALUES ('UPDATE', ?, ?, ?, ?, ?, 'rule_based')`,
      [entry.id, `Updated fields: ${reportedFields.join(', ')}${contentEditsAuditSuffix(editReceipt)}`, actorType, actorId, sessionId]
    );

    let embeddingNote: WriteEmbeddingNote | undefined;
    // The primary update, history and FTS are outside the vector store's savepoint.
    if (contentChanged) {
      const stored = storeStateInline(db, stateRoute, { rowid: entry.id, sourceText: input.content!, produced, path: 'scalar', replace: true });
      if (!stored || (!stored.stored && stored.reason !== 'source_changed' && stored.reason !== 'row_gone')) {
        // Content already invalidated provenance. A missing vec0 extension may prevent the
        // physical deletion; the pending row still cannot contribute a stale meaning signal.
        try { db.run('DELETE FROM vec_state_entries WHERE rowid = ?', [entry.id]); } catch { /* best effort */ }
        db.run("UPDATE state_entries SET embedding_status = 'pending' WHERE id = ?", [entry.id]);
      }
      embeddingNote = pendingEmbeddingNote(db, embeddingProvider, stored, produced);
    }

    // CP-stm-087 S04: only when THIS update's persisted five-field text actually changed (never because the row
    // was already pending — that backlog belongs to the external drain).
    if (lexicalTextChanged(ftsOld, ftsNew)) maintainWrittenCoverage(db, [entry.id]);

    // CP-027: Increment backup_change_counter for change detection
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    db.exec('COMMIT');

    // CP-stm-128 §3.3: the linking entries, first after COMMIT, when the text changed, the status became disputed or
    // eliminated, or a links argument added or removed an identity. linkedFrom never throws (a failure is a fault word).
    const statusFlagged = reportedFields.includes('epistemic_status')
      && (input.epistemic_status === 'disputed' || input.epistemic_status === 'eliminated');
    const linked = contentChanged || statusFlagged || (linkRequest.mode !== 'none' && !!linkPlan?.identitiesChanged)
      ? linkedFrom(db, [{ entry_id: input.entry_id }]) : undefined;

    samsDebug.info('write', 'sams_update executed', { entryId: input.entry_id, version: newVersion, fieldsChanged: reportedFields });

    // Cross-project notification parity (CP-028.11)
    if (targetProjectId && federationDb) {
      let currentProjectId: string | undefined;
      try {
        // Resolve current project ID for provenance (from SOURCE db, not target)
        const currentProjectRow = sourceDb.query<{ value: string }, []>(
          `SELECT value FROM project_meta WHERE key = 'project_uuid'`
        ).get();
        currentProjectId = currentProjectRow?.value;
        const binding = currentProjectId && targetProjectId !== currentProjectId
          ? ownFederationBinding(federationDb) : { allowed: true as const };
        if (!binding.allowed) {
          // CP-stm-094 A6: refused optional notification; the committed update stands.
          warnings.push(notificationRefusedWarning(binding.fact));
        } else if (currentProjectId && targetProjectId !== currentProjectId) {
          createCrossProjectNotification(
            federationDb,
            currentProjectId,
            targetProjectId,
            input.title ?? input.entry_id,
            input.entry_id,
            sessionContext?.agent_name ?? 'unknown',
            input.entry_id,
          );
        }
      } catch (err) {
        // Stay within this post-commit boundary: the outer catch would attempt ROLLBACK.
        try {
          samsDebug.warn('write', 'Cross-project notification failed (non-fatal)', {
            operation: 'sams_update', sourceProjectId: currentProjectId ?? null, targetProjectId,
            entryId: input.entry_id, error: err instanceof Error ? err.message : String(err),
          });
        } catch { /* notification diagnostics are nonfatal too */ }
      }
    }

    return placeLinksKey<UpdateOutput>({
      entry_id: input.entry_id,
      version: newVersion,
      fields_changed: reportedFields,
      history_id: historyId,
      warnings: warnings.length > 0 ? warnings : undefined,
      // CP-stm-106 G2 (Principal's ruling): the pending-embedding note precedes the edit receipt, so CP-096's
      // receipt stays the LAST key of the output.
      ...(embeddingNote ? { embedding: embeddingNote } : {}),
      // CP-stm-096 P9: the receipt only when edits changed the stored body.
      ...(editReceipt && contentChanged ? { content_edits: editReceipt } : {}),
    }, finishLinks(linkPlan, linked, { entry_id: input.entry_id, version: newVersion }));
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ─── sams_supersede ─────────────────────────────────────────

/** Refuse unusable inherited metadata before a supersede can commit; never silently discard it. */
function decodeSupersedeArray(value: string | null, field: 'tags' | 'triggers'): string[] | null {
  if (value === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new ValidationError(`Stored ${field} is not valid JSON; supply ${field} explicitly to supersede this entry`, field); }
  if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
    throw new ValidationError(`Stored ${field} is not an array of strings; supply ${field} explicitly to supersede this entry`, field);
  }
  return parsed;
}

/**
 * Create a new entry that explicitly supersedes an existing one (§4.1).
 * CP-017: Supports cross-project writes via target_project parameter.
 *
 * @param federationDb Optional federation DB for cross-project resolution
 * @param currentProjectId Current project ID for provenance metadata
 */
/** CP-stm-090 B-D (Q17): `different_subject`, when supplied, must be a boolean; checked before any read or write. */
function requireSubjectFlag(value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new ValidationError('different_subject must be true or false when supplied', 'different_subject');
  }
}

export async function supersedeEntry(
  db: Database,
  input: SupersedeInput,
  embeddingProvider: EmbeddingProvider | null,
  sessionContext?: SessionContext,
  federationDb?: Database | null,
  currentProjectId?: string,
): Promise<SupersedeOutput> {
  using hold = new TargetHold();
  requireSubjectFlag((input as { different_subject?: unknown }).different_subject);
  let targetProjectId: string | undefined;
  // Cross-project resolution (§8.5, CP-017)
  if (input.target_project) {
    if (!federationDb) {
      throw new SAMSError('FEDERATION_UNAVAILABLE', 'Federation unavailable — cannot resolve target project');
    }
    const target = resolveTargetProject(federationDb, input.target_project);
    if (!target) {
      throw new SAMSError('TARGET_NOT_FOUND', `Target project not found: ${input.target_project}`);
    }
    targetProjectId = target.projectId;
    db = hold.open(target.dbPath, federationDb);
  }
  const isForeignProject = targetProjectId !== undefined && targetProjectId !== currentProjectId;
  // Validate required fields
  if (!input.entry_id) throw new ValidationError('entry_id is required', 'entry_id');
  // CP-stm-096 P3: exactly one text form; a form is given when its argument is not undefined (an empty
  // new_content beside content_edits is still two forms).
  if (input.new_content !== undefined && input.content_edits !== undefined) {
    throw new ValidationError('give either new_content or content_edits, not both', 'content_edits');
  }
  if (input.content_edits === undefined && (!input.new_content || input.new_content.trim().length === 0)) {
    throw new ValidationError('new_content is required and must be non-empty', 'new_content');
  }
  // CP-stm-096 P6: an edit's meaning depends on the text it was composed against.
  if (input.content_edits !== undefined && input.version === undefined) {
    throw new ValidationError('content_edits needs version: the version of the entry you read', 'version');
  }
  if (!input.reason) throw new ValidationError('reason is required', 'reason');

  input = { ...input, entry_id: requireEntryId(db, input.entry_id, 'entry_id', input.target_project) };
  // CP-stm-128: format rules and the registry lookup now; resolution against the predecessor's links waits for the transaction.
  const linkRequest = parseLinkRequest(input, { db, federationDb, allowChange: true });
  requireLinksColumn(db, linkRequest);
  // Look up old entry
  const oldEntry = db.query<EntryRow, [string]>(
    `SELECT id, entry_id, type, section, title, content, version, invalid_at,
            supersedes_id, confidence, confidence_source, epistemic_status,
            subject_type, subject_id, tags, triggers, injection_priority,
            foundational, merge_generation, created_at, preserve_until,
            storage_strength, access_count
     FROM state_entries WHERE entry_id = ?`
  ).get(input.entry_id);

  if (!oldEntry) {
    throw new ValidationError(`Entry not found: ${input.entry_id}`, 'entry_id');
  }

  assertActiveEntryType(oldEntry.type, 'entry_id');

  if (oldEntry.invalid_at !== null) {
    const replacement = findReplacement(db, oldEntry.id).immediate;
    throw new EntrySupersededError(oldEntry.entry_id, replacement?.entry_id ?? null, replacement?.via ?? null);
  }

  // CP-stm-096 P6: with `version`, the supersede is refused if the entry changed since the caller read it.
  if (input.version !== undefined && oldEntry.version !== input.version) {
    throw new VersionConflictError(input.entry_id, input.version, oldEntry.version);
  }
  // CP-stm-096 C4/P4: the successor's text, given whole or spliced from the text read at the checked version.
  const contentWarnings: string[] = [];
  let editReceipt: ContentEditReceipt | undefined;
  let newContent: string;
  if (input.content_edits !== undefined) {
    const spliced = applyContentEdits(oldEntry.content, input.content_edits, { entryId: input.entry_id, version: oldEntry.version });
    newContent = spliced.text;
    editReceipt = spliced.receipt;
    if (spliced.text === oldEntry.content) contentWarnings.push(CONTENT_EDITS_UNCHANGED_WARNING);
  } else {
    newContent = input.new_content!;
  }

  // Inherit fields from old entry
  const newType = input.type ?? oldEntry.type;
  assertActiveEntryType(newType);
  const section = input.section ?? oldEntry.section;
  const title = input.title ?? oldEntry.title ?? deriveTitle(newContent);
  const tags = input.tags !== undefined ? JSON.stringify(input.tags) : oldEntry.tags;
  const triggers = input.triggers !== undefined ? JSON.stringify(input.triggers) : oldEntry.triggers;
  // These selected values also feed the result. Validate now, not after COMMIT/notification.
  const reportedTags = decodeSupersedeArray(tags, 'tags');
  const reportedTriggers = decodeSupersedeArray(triggers, 'triggers');
  const validAt = input.valid_at ?? null;
  const confidence = input.confidence ?? oldEntry.confidence;
  const confidenceSource = input.confidence_source ?? oldEntry.confidence_source;
  const epistemicStatus = input.epistemic_status ?? 'asserted';
  const subjectType = input.subject_type ?? oldEntry.subject_type;
  const subjectId = input.subject_id ?? oldEntry.subject_id;
  const tier = rederiveTier({
    oldType: oldEntry.type,
    oldSection: oldEntry.section,
    newType,
    newSection: section,
    storedInjectionPriority: oldEntry.injection_priority,
    storedFoundational: oldEntry.foundational,
    explicitInjectionPriority: input.injection_priority,
    explicitFoundational: input.foundational,
  });
  const preserveUntil = input.preserve_until ?? oldEntry.preserve_until;

  // Actor attribution
  // Framework role never becomes the stored actor category (Decision 45, HM-01-010).
  const actorType = 'agent';
  const actorId = input.on_behalf_of_actor_id ?? sessionContext?.agent_name ?? 'unknown';
  const sessionId = input.on_behalf_of_session_id ?? sessionContext?.session_id ?? null;
  const executorSessionId = sessionContext?.session_id ?? null;
  const sourceSessionIndex = sessionContext?.session_index ?? null;

  // Compute new content hash and embedding BEFORE transaction (HM-02-001)
  const normalized = normalizeForHashing(newContent);
  const contentHash = await computeSHA256(normalized);
  const estimatedTokens = Math.ceil(newContent.length / 4);

  // CP-026: Re-evaluate passthrough threshold for new content
  const summary = chooseCompactSummary(newContent, input.compact_summary);
  const compactSummary = summary.summary;
  const summarySource = summary.source;

  let produced: AttributedEmbedding = { vector: null, binding: null, attribution: null };
  const stateRoute = inlineRoute(db, 'state', embeddingProvider ?? null); // CP-stm-108
  if (embeddingProvider) {
    produced = await embedInline(stateRoute, newContent);
  }

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');

  let newEntryId: string;
  let embeddingNote: WriteEmbeddingNote | undefined;
  let linkPlan: LinkPlan;
  db.exec('BEGIN IMMEDIATE');
  try {
    const sessionIndex = isForeignProject ? readSessionCounter(db) : sourceSessionIndex;
    // CP-stm-091 C3: the retired entry's journaled fields, read inside the transaction before and after its retirement.
    const oldBefore = readJournalImage(db, oldEntry.id);
    // CP-stm-128 (ruling A): the predecessor's links, read inside the transaction; they are what carries.
    const held = parseStoredLinks(oldBefore?.links ?? null, input.entry_id);
    // (1) Update old entry: invalidate, archive, supersede, halve confidence
    // CP-stm-089 G1: only while it is still current. A concurrent call that retired it first is refused here, before
    // the successor insert, so the rollback leaves no successor, counter, history, audit, lineage or coverage change.
    // RETURNING counts only this statement's rows; bun:sqlite's `changes` also counts trigger-made writes.
    // CP-stm-096 P6: with `version`, only while the entry is still at that version. The guard binds the text (a
    // REINFORCE's confidence change does not bump the version and is not detected).
    const versionGuard = input.version !== undefined ? ' AND version = ?' : '';
    const invalidated = db.query<{ id: number }, number[]>(
      `UPDATE state_entries
       SET invalid_at = datetime('now'),
           expired_at = datetime('now'),
           injection_priority = 'ARCHIVE',
           epistemic_status = 'superseded',
           confidence = confidence * ?,
           confidence_source = 'bayesian'
       WHERE id = ? AND invalid_at IS NULL${versionGuard}
       RETURNING id`
    ).all(...[CONFIDENCE_CONTRADICTION_FACTOR, oldEntry.id, ...(input.version !== undefined ? [input.version] : [])]);
    if (invalidated.length !== 1) {
      // Currency first: a retired entry is ENTRY_SUPERSEDED; a current entry at another version is VERSION_CONFLICT.
      const current = db.query<{ invalid_at: string | null; version: number }, [number]>(
        `SELECT invalid_at, version FROM state_entries WHERE id = ?`
      ).get(oldEntry.id);
      if (!current || current.invalid_at !== null || input.version === undefined) {
        const replacement = findReplacement(db, oldEntry.id).immediate;
        throw new EntrySupersededError(oldEntry.entry_id, replacement?.entry_id ?? null, replacement?.via ?? null);
      }
      throw new VersionConflictError(input.entry_id, input.version, current.version);
    }
    const oldAfter = readJournalImage(db, oldEntry.id)!;

    // (2) Generate new entry_id
    const seqRow = db.query<{ value: string }, []>(
      `UPDATE project_meta SET value = CAST(value AS INTEGER) + 1, modified_at = datetime('now')
       WHERE key = 'entry_sequence' RETURNING CAST(value AS INTEGER) as value`
    ).get();
    if (!seqRow) throw new Error('Failed to increment entry_sequence');
    const newSeq = parseInt(seqRow.value, 10);

    // Get project UUID for entry ID (CP-028.07)
    const uuidRow = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_uuid'`
    ).get();
    const projectIdentity = uuidRow?.value
      ?? db.query<{ value: string }, []>(`SELECT value FROM project_meta WHERE key = 'project_id'`).get()?.value
      ?? 'unknown';
    newEntryId = `${projectIdentity}:${newSeq}`;

    // CP-stm-128 §3.3: the successor's links. Without a links argument the predecessor's carry, with their dates and
    // markers (carried where the text differs); a different subject carries none, and each is named as removed.
    // A predecessor holding no links, superseded with no link argument, has nothing to plan (no lookup, no hash).
    if (linkRequest.mode === 'none' && held.length === 0) linkPlan = noLinksPlan();
    else {
      const resolvedLinks = resolveLinkRequest(linkRequest, { held, ownProject: ownProjectForms(db).canonical,
        selfNumbers: [newSeq], replacedNumbers: [entryNumber(oldEntry.entry_id)] });
      const differentSubject = input.different_subject === true;
      linkPlan = planLinks({ request: resolvedLinks, base: differentSubject ? [] : held,
        dropped: differentSubject ? held.map(link => ({ link, why: 'different subject' as const })) : [],
        marker: contentMarker(newContent), now: linkClock(), reportCarried: true });
    }
    const linkColumn = linkPlan.value !== null ? ', links' : '';

    // Build metadata
    const metadata: Record<string, any> = {
      compact_summary_source: summarySource,
      supersession_source: input.entry_id,
    };
    // CP-stm-090 B-D: the successor answers a different topic or question; its predecessors' ratings stop here.
    if (input.different_subject === true) metadata.subject_continuity = 'different';
    // Resolved routing alone supplies provenance, including an explicit self-target.
    if (targetProjectId !== undefined) {
      if (currentProjectId) metadata.source_project_id = currentProjectId;
      if (executorSessionId) metadata.source_executor_session_id = executorSessionId;
      if (sourceSessionIndex !== null) metadata.source_session_index = sourceSessionIndex;
      metadata.cross_project = true;
    }

    // Determine embedding_status for the new entry
    const newEmbeddingStatus = 'pending';

    // (2) Insert new entry with supersedes_id
    const insertResult = db.query<{ id: number }, any[]>(
      `INSERT INTO state_entries (
        entry_id, type, section, title, content, compact_summary, estimated_tokens,
        valid_at, executor_session_id, director_session_id,
        actor_type, actor_id, subject_type, subject_id,
        epistemic_status, foundational, confidence, confidence_source,
        merge_generation, injection_priority, version,
        supersedes_id, supersession_reason,
        times_derived, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_session_index, preserve_until, tags, triggers,
        content_hash, embedding_status, metadata${linkColumn}
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        0, ?, 1,
        ?, ?,
        1, 0.5, 1.0,
        0, 0.0, 0,
        ?, ?, ?, ?,
        ?, ?, ?${linkColumn ? ', ?' : ''}
      ) RETURNING id`
    ).get(
      newEntryId, newType, section, title, newContent, compactSummary, estimatedTokens,
      validAt, executorSessionId, sessionId,
      actorType, actorId, subjectType, subjectId,
      epistemicStatus, tier.foundational, confidence, confidenceSource,
      tier.injection_priority,
      oldEntry.id, input.reason,
      sessionIndex, preserveUntil, tags, triggers,
      contentHash, newEmbeddingStatus, JSON.stringify(metadata),
      ...(linkPlan.value !== null ? [linkPlan.value] : []),
    );
    if (!insertResult) throw new Error('INSERT new entry failed');
    const newId = insertResult.id;

    // (3) Record lineage
    db.run(
      `INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
       VALUES (?, ?, ?, 'primary')`,
      [newId, oldEntry.id, sessionId]
    );

    // (4) Record state_history for the old entry: every field its retirement changed (CP-stm-091 C3). One
    // timestamp, taken after the successor INSERT, binds these rows and the successor's creation row.
    const at = journalTimestamp(db);
    journalImageChanges(db, {
      stateEntryId: oldEntry.id, before: oldBefore!, after: oldAfter, at,
      reason: field => field === 'epistemic_status' ? input.reason : `superseded by ${newEntryId}`,
      actorType, actorId, sessionId,
      order: RETIREMENT_FIELD_ORDER,
    });

    // Record state_history for new entry; CP-stm-104: the creation row is its own write.
    const creationRow = db.run(
      `INSERT INTO state_history (state_entry_id, action, sequence_number, field_changed, new_value, actor_type, actor_id, session_id, created_at)
       VALUES (?, 'WRITE', 1, 'content', ?, ?, ?, ?, ?)`,
      [newId, newContent, actorType, actorId, sessionId, at]
    );
    stampWriteId(db, [creationRow.lastInsertRowid]);

    // (4) Audit log entries for both operations
    db.run(
      `INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
       VALUES ('SUPERSEDE', ?, ?, ?, ?, ?, 'rule_based')`,
      [oldEntry.id, `Superseded by ${newEntryId}: ${input.reason}`, actorType, actorId, sessionId]
    );
    db.run(
      `INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
       VALUES ('CREATE', ?, ?, ?, ?, ?, 'rule_based')`,
      [newId, `Supersession replacement for ${input.entry_id}${contentEditsAuditSuffix(editReceipt)}`, actorType, actorId, sessionId]
    );

    const stored = storeStateInline(db, stateRoute, { rowid: newId, sourceText: newContent, produced, path: 'scalar' });
    if (stored && !stored.stored && stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
      db.run("UPDATE state_entries SET embedding_status='pending' WHERE id=?", [newId]);
    }
    embeddingNote = pendingEmbeddingNote(db, embeddingProvider, stored, produced);

    // CP-stm-087 S08: the successor row joins the word-coverage store (the predecessor's validity change needs no posting work).
    maintainWrittenCoverage(db, [newId]);

    // CP-027: Increment backup_change_counter for change detection
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // A post-commit fault must not attempt to roll back a durable replacement or mask its own error.
  // CP-stm-128 §3.3: every supersede lists the entries whose links name the old entry, first after COMMIT.
  const linked = linkedFrom(db, [{ entry_id: oldEntry.entry_id }]);
  samsDebug.info('write', 'sams_supersede executed', { oldEntryId: input.entry_id, newEntryId, reason: input.reason?.substring(0, 80) });

  // Cross-project notification parity (CP-028.11)
  // CP-stm-094 A6: refused (no confirmed own registration) → warning; the replacement stands.
  let notificationWarning: string | null = null;
  if (targetProjectId && federationDb && currentProjectId && isForeignProject) {
    const binding = ownFederationBinding(federationDb);
    if (!binding.allowed) notificationWarning = notificationRefusedWarning(binding.fact);
  }
  if (targetProjectId && federationDb && currentProjectId && !notificationWarning) {
    try {
      if (isForeignProject) createCrossProjectNotification(
        federationDb,
        currentProjectId,
        targetProjectId,
        title ?? newEntryId,
        newEntryId,
        sessionContext?.agent_name ?? 'unknown',
        newEntryId,
      );
    } catch (err) {
      try {
        samsDebug.warn('write', 'Cross-project notification failed (non-fatal)', {
          operation: 'sams_supersede', sourceProjectId: currentProjectId, targetProjectId,
          entryId: newEntryId, error: err instanceof Error ? err.message : String(err),
        });
      } catch { /* notification diagnostics are nonfatal too */ }
    }
  }

  // Get invalidated_at timestamp
  const invalidatedRow = db.query<{ invalid_at: string }, [number]>(
    `SELECT invalid_at FROM state_entries WHERE id = ?`
  ).get(oldEntry.id);

  return placeLinksKey<SupersedeOutput>({
    new_entry_id: newEntryId,
    old_entry_id: input.entry_id,
    old_entry_invalidated_at: invalidatedRow?.invalid_at ?? now,
    successor_metadata: {
      title: { value: title, source: input.title !== undefined ? 'explicit' : oldEntry.title !== null ? 'inherited' : 'default' },
      section: { value: section, source: input.section !== undefined ? 'explicit' : 'inherited' },
      tags: { value: reportedTags, source: input.tags !== undefined ? 'explicit' : 'inherited' },
      triggers: { value: reportedTriggers, source: input.triggers !== undefined ? 'explicit' : 'inherited' },
      subject_type: { value: subjectType, source: input.subject_type !== undefined ? 'explicit' : 'inherited' },
      subject_id: { value: subjectId, source: input.subject_id !== undefined ? 'explicit' : 'inherited' },
      confidence: { value: confidence, source: input.confidence !== undefined ? 'explicit' : 'inherited' },
      confidence_source: { value: confidenceSource, source: input.confidence_source !== undefined ? 'explicit' : 'inherited' },
      epistemic_status: { value: epistemicStatus, source: input.epistemic_status !== undefined ? 'explicit' : 'default' },
      valid_at: { value: validAt, source: input.valid_at !== undefined ? 'explicit' : 'default' },
      type: { value: newType, source: input.type !== undefined ? 'explicit' : 'inherited' },
      injection_priority: { value: tier.injection_priority, source: tier.injection_priority_source },
      foundational: { value: tier.foundational === 1, source: tier.foundational_source },
      preserve_until: { value: preserveUntil, source: input.preserve_until !== undefined ? 'explicit' : 'inherited' },
    },
    compact_summary_status: summary.status,
    // CP-stm-090 B-D: reported only when the caller supplied the declaration, so the default output keeps its shape.
    ...(input.different_subject === undefined ? {} : { subject_continues: input.different_subject !== true }),
    // CP-stm-096: the unchanged-text warning joins the summary warnings; CP-stm-094 A: so does a refused
    // optional notification. Undefined when all are empty.
    warnings: contentWarnings.length + (summary.warnings?.length ?? 0) + (notificationWarning ? 1 : 0) > 0
      ? [...contentWarnings, ...(summary.warnings ?? []), ...(notificationWarning ? [notificationWarning] : [])]
      : undefined,
    // CP-stm-106 G2 (Principal's ruling): the pending-embedding note precedes CP-096's receipt, which stays last.
    ...(embeddingNote ? { embedding: embeddingNote } : {}),
    ...(editReceipt ? { content_edits: editReceipt } : {}),
  }, finishLinks(linkPlan, linked, { entry_id: newEntryId, version: 1 }));
}

// ─── sams_merge ─────────────────────────────────────────────

/**
 * Synthesize multiple existing SAMS entries into one (§4.1).
 *
 * - Pre-merge semantic coherence check (cosine ≥ 0.70 among ALL source pairs)
 * - always-loaded protection check
 * - preserve_until check
 * - Create merged entry with merge_generation = max(sources) + 1
 * - Invalidate source entries
 * - Create state_lineage records
 * - Confidence = mean(sources) × 0.9
 */
export async function mergeEntries(
  db: Database,
  input: MergeInput,
  embeddingProvider: EmbeddingProvider | null,
  sessionContext?: SessionContext,
  /** CP-stm-128: the registry of projects, for link addresses naming another project (none: those are refused). */
  federationDb?: Database | null,
): Promise<MergeOutput> {
  requireSubjectFlag((input as { different_subject?: unknown }).different_subject);
  // Validate required fields
  if (!input.content || input.content.trim().length === 0) {
    throw new ValidationError('content is required and must be non-empty', 'content');
  }
  if (!input.source_entry_ids || input.source_entry_ids.length < 2) {
    throw new ValidationError('source_entry_ids must contain at least 2 entries', 'source_entry_ids');
  }

  // Look up all source entries
  const sourceEntries: EntryRow[] = [];
  for (const eid of input.source_entry_ids) {
    const storedId = requireEntryId(db, eid, 'source_entry_ids');
    if (sourceEntries.some(entry => entry.entry_id === storedId)) {
      throw new ValidationError(`Two source IDs resolve to the same entry: ${storedId}`, 'source_entry_ids');
    }
    const entry = db.query<EntryRow, [string]>(
      `SELECT id, entry_id, type, section, title, content, version, invalid_at,
              supersedes_id, confidence, confidence_source, epistemic_status,
              subject_type, subject_id, tags, triggers, injection_priority,
              foundational, merge_generation, created_at, preserve_until,
              storage_strength, access_count
       FROM state_entries WHERE entry_id = ?`
    ).get(storedId);
    if (!entry) throw new ValidationError(`Entry not found: ${eid}`, 'source_entry_ids');
    assertActiveEntryType(entry.type, 'source_entry_ids');
    if (entry.invalid_at !== null) {
      throw new ValidationError(`Entry already invalidated: ${eid}`, 'source_entry_ids');
    }
    sourceEntries.push(entry);
  }
  // CP-stm-128: format rules and the registry lookup now; resolution against the sources' links waits for the transaction.
  const linkRequest = parseLinkRequest(input, { db, federationDb, allowChange: true });
  requireLinksColumn(db, linkRequest);

  // ─── Protection checks ────────────────────────────────────────
  const now = new Date();
  const protectedEntries: { entry_id: string; preserve_until: string | null; reason: 'preserve_until' | 'always_loaded' }[] = [];

  for (const entry of sourceEntries) {
    // Check preserve_until
    if (entry.preserve_until) {
      const preserveDate = new Date(entry.preserve_until);
      if (preserveDate > now) {
        protectedEntries.push({ entry_id: entry.entry_id, preserve_until: entry.preserve_until, reason: 'preserve_until' });
        continue;
      }
    }

    // ALWAYS_LOADED entries are always protected from merging (§4.7)
    if (entry.injection_priority === 'ALWAYS_LOADED') {
      protectedEntries.push({ entry_id: entry.entry_id, preserve_until: null, reason: 'always_loaded' });
      continue;
    }

  }

  if (protectedEntries.length > 0) {
    throw new ProtectedEntryError(protectedEntries);
  }

  // ─── Pre-merge coherence check (§4.1) ─────────────────────────
  let warning: MergeOutput['warning'] = undefined;
  const lowPairs: { entry_a: string; entry_b: string; similarity: number }[] = [];

  // Get embeddings for all source entries. CP-stm-108 B2: from the state consumer's active family, at its space's
  // coherence threshold (nomic: today's table and constant).
  const coherenceSpace = activeReadSpace(db, 'state');
  const coherenceFamily = coherenceSpace === 'nomic' ? { table: 'vec_state_entries' } : consumerReadTable(db, 'state', coherenceSpace);
  const coherenceThreshold = readerCalibration(coherenceSpace)?.mergeCoherence.value ?? MERGE_COHERENCE_THRESHOLD;
  let fetchedEmbeddings = new Map<number, Float32Array>();
  try { if (coherenceFamily) fetchedEmbeddings = getEligibleVectors(db, coherenceFamily.table, sourceEntries.map(entry => entry.id),
    undefined, embeddingProvider?.embeddingMode ?? 'gpu'); }
  catch { /* optional coherence evidence; do not turn its read failure into a blocked merge */ }
  // Preserve caller order in low_pairs; the batched physical SELECT returns rowid order.
  const sourceEmbeddings = new Map(sourceEntries.flatMap(entry => {
    const vector = fetchedEmbeddings.get(entry.id);
    return vector ? [[entry.id, vector] as const] : [];
  }));
  const hasAllEmbeddings = sourceEntries.every(entry => sourceEmbeddings.has(entry.id));

  if (sourceEmbeddings.size >= 2) {
    // Check pairwise cosine similarity
    const entries = [...sourceEmbeddings.entries()];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const sim = cosineSimilarity(entries[i][1], entries[j][1]);
        if (sim < coherenceThreshold) {
          const entryA = sourceEntries.find(e => e.id === entries[i][0])!;
          const entryB = sourceEntries.find(e => e.id === entries[j][0])!;
          lowPairs.push({
            entry_a: entryA.entry_id,
            entry_b: entryB.entry_id,
            similarity: parseFloat(sim.toFixed(4)),
          });
        }
      }
    }
    if (lowPairs.length > 0) {
      warning = {
        type: 'LOW_SOURCE_COHERENCE',
        details: `${lowPairs.length} pair(s) below coherence threshold ${coherenceThreshold}`,
        low_pairs: lowPairs,
      };
    }
  }

  // ─── Compute new entry properties ─────────────────────────────
  // Type: inferred from common source type or explicit
  let type: unknown = input.type;
  if (type === undefined) {
    const types = new Set(sourceEntries.map(e => e.type));
    if (types.size === 1) {
      type = [...types][0];
    } else {
      throw new ValidationError(
        'Sources have mixed types — type must be explicitly specified',
        'type'
      );
    }
  }
  assertActiveEntryType(type);
  const resolvedType = type;

  // Section: inferred from common source section or explicit
  const section = input.section ?? (new Set(sourceEntries.map(e => e.section)).size === 1
    ? sourceEntries[0].section : null);

  // Subject: inferred from common source or explicit
  const subjectType = input.subject_type ?? (new Set(sourceEntries.map(e => e.subject_type)).size === 1
    ? sourceEntries[0].subject_type : null);
  const subjectId = input.subject_id ?? (new Set(sourceEntries.map(e => e.subject_id)).size === 1
    ? sourceEntries[0].subject_id : null);

  // merge_generation = max(sources) + 1 (§4.1 step 4)
  const maxGen = Math.max(...sourceEntries.map(e => e.merge_generation));
  const mergeGeneration = maxGen + 1;

  // Confidence = mean(source confidences) × 0.9 (§7.4.1)
  const meanConfidence = sourceEntries.reduce((sum, e) => sum + e.confidence, 0) / sourceEntries.length;
  const newConfidence = meanConfidence * CONFIDENCE_MERGE_PENALTY;

  // confidence_source = 'derived' unless all explicit (§4.1 step 5)
  const allExplicit = sourceEntries.every(e => e.confidence_source === 'explicit');
  const confidenceSource = allExplicit ? 'explicit' : 'derived';

  const epistemicStatus = input.epistemic_status ?? 'asserted';
  const title = input.title ?? deriveTitle(input.content);

  // Actor attribution
  // Framework role never becomes the stored actor category (Decision 45, HM-01-010).
  const actorType = 'agent';
  const actorId = input.on_behalf_of_actor_id ?? sessionContext?.agent_name ?? 'unknown';
  const sessionId = input.on_behalf_of_session_id ?? input.session_id ?? sessionContext?.session_id ?? null;
  const executorSessionId = sessionContext?.session_id ?? null;
  const sessionIndex = sessionContext?.session_index ?? null;

  // Compute hash and embedding BEFORE transaction (HM-02-001)
  const normalized = normalizeForHashing(input.content);
  const contentHash = await computeSHA256(normalized);
  const estimatedTokens = Math.ceil(input.content.length / 4);

  // CP-026: Re-evaluate passthrough threshold for merged content
  const summary = chooseCompactSummary(input.content, input.compact_summary);
  const compactSummary = summary.summary;
  const summarySource = summary.source;

  let produced: AttributedEmbedding = { vector: null, binding: null, attribution: null };
  const stateRoute = inlineRoute(db, 'state', embeddingProvider ?? null); // CP-stm-108
  if (embeddingProvider) {
    produced = await embedInline(stateRoute, input.content);
  }

  // Build metadata
  const metadata: Record<string, any> = {
    compact_summary_source: summarySource,
    merge_sources: sourceEntries.map(entry => entry.entry_id),
    merge_generation: mergeGeneration,
  };
  // CP-stm-090 B-D: the merged entry answers a different topic or question; the sources' ratings stop here.
  if (input.different_subject === true) metadata.subject_continuity = 'different';
  if (!hasAllEmbeddings) metadata.coherence_check = 'skipped_no_embeddings';

  // Determine embedding_status for the merged entry
  const mergedEmbeddingStatus = 'pending';

  db.exec('BEGIN IMMEDIATE');
  try {
    // (1) Generate new entry_id
    const seqRow = db.query<{ value: string }, []>(
      `UPDATE project_meta SET value = CAST(value AS INTEGER) + 1, modified_at = datetime('now')
       WHERE key = 'entry_sequence' RETURNING CAST(value AS INTEGER) as value`
    ).get();
    if (!seqRow) throw new Error('Failed to increment entry_sequence');
    const newSeq = parseInt(seqRow.value, 10);

    // Get project UUID for entry ID (CP-028.07)
    const uuidRow = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_uuid'`
    ).get();
    const projectIdentity = uuidRow?.value
      ?? db.query<{ value: string }, []>(`SELECT value FROM project_meta WHERE key = 'project_id'`).get()?.value
      ?? 'unknown';
    const newEntryId = `${projectIdentity}:${newSeq}`;

    // CP-stm-128 §3.3 (ruling A, ruling G): each source's links, read inside the transaction before the merged INSERT.
    // Without a links argument their union carries, less links to a merged source; every carried link is carried.
    const sourceLinks = sourceEntries.map(source => readStoredLinks(db, source.id, source.entry_id));
    // Sources holding no links, merged with no link argument: nothing to plan (no lookup, no hash).
    let linkPlan: LinkPlan;
    if (linkRequest.mode === 'none' && sourceLinks.every(links => links.length === 0)) linkPlan = noLinksPlan();
    else {
      const ownProject = ownProjectForms(db).canonical;
      const sourceNumbers = sourceEntries.map(source => entryNumber(source.entry_id));
      const { union, toSources } = mergeUnion(sourceLinks, ownProject, sourceNumbers);
      const resolvedLinks = resolveLinkRequest(linkRequest, { held: sourceLinks.flat(), ownProject,
        selfNumbers: [newSeq], replacedNumbers: sourceNumbers });
      const differentSubject = input.different_subject === true;
      const dropped: Array<{ link: StoredLink; why: RemovedWhy }> = [
        ...(differentSubject ? union.map(link => ({ link, why: 'different subject' as const })) : []),
        ...toSources.map(link => ({ link, why: 'points at a merged source' as const })),
      ];
      linkPlan = planLinks({ request: resolvedLinks, base: differentSubject ? [] : union, dropped,
        marker: contentMarker(input.content), now: linkClock(), reportCarried: true });
    }
    const linkColumn = linkPlan.value !== null ? ', links' : '';

    // Foundational: OR of source foundational flags
    const foundational = sourceEntries.some(e => e.foundational) ? 1 : 0;

    // Derive injection_priority: if ANY source was ALWAYS_LOADED, preserve it (FIX-V5)
    const mergedInjectionPriority = sourceEntries.some(e => e.injection_priority === 'ALWAYS_LOADED')
      ? 'ALWAYS_LOADED'
      : deriveInjectionPriority(resolvedType, section ?? '');

    // (1) Create merged entry
    const insertResult = db.query<{ id: number }, any[]>(
      `INSERT INTO state_entries (
        entry_id, type, section, title, content, compact_summary, estimated_tokens,
        valid_at, executor_session_id, director_session_id,
        actor_type, actor_id, subject_type, subject_id,
        epistemic_status, foundational, confidence, confidence_source,
        merge_generation, injection_priority, version,
        times_derived, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_session_index, tags, triggers,
        content_hash, embedding_status, metadata${linkColumn}
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        NULL, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, 1,
        1, 0.5, 1.0,
        0, 0.0, 0,
        ?, ?, ?,
        ?, ?, ?${linkColumn ? ', ?' : ''}
      ) RETURNING id`
    ).get(
      newEntryId, resolvedType, section, title, input.content, compactSummary, estimatedTokens,
      executorSessionId, sessionId,
      actorType, actorId, subjectType, subjectId,
      epistemicStatus, foundational, newConfidence, confidenceSource,
      mergeGeneration, mergedInjectionPriority,
      sessionIndex,
      JSON.stringify(input.tags ?? unionSourceArrays(sourceEntries.map(entry => entry.tags))),
      JSON.stringify(input.triggers ?? unionSourceArrays(sourceEntries.map(entry => entry.triggers))),
      contentHash, mergedEmbeddingStatus, JSON.stringify(metadata),
      ...(linkPlan.value !== null ? [linkPlan.value] : []),
    );
    if (!insertResult) throw new Error('INSERT merged entry failed');
    const newId = insertResult.id;

    // (2) Invalidate source entries and (3) create lineage records
    const lineageIds: number[] = [];
    const invalidatedEntries: string[] = [];
    // CP-stm-091 C3: each source's journaled fields before and after its retirement, journaled after the loop.
    const retiredImages: Array<{ id: number; before: JournalImage; after: JournalImage }> = [];

    for (const source of sourceEntries) {
      const sourceBefore = readJournalImage(db, source.id);
      // Invalidate source
      // CP-stm-089 G2: only while the source is still current; a source retired by a concurrent call refuses the merge.
      const invalidated = db.query<{ id: number }, [number]>(
        `UPDATE state_entries
         SET invalid_at = datetime('now'),
             expired_at = datetime('now'),
             injection_priority = 'ARCHIVE',
             epistemic_status = 'superseded'
         WHERE id = ? AND invalid_at IS NULL
         RETURNING id`
      ).all(source.id);
      if (invalidated.length !== 1) {
        throw new ValidationError(`Entry already invalidated: ${source.entry_id}`, 'source_entry_ids');
      }
      retiredImages.push({ id: source.id, before: sourceBefore!, after: readJournalImage(db, source.id)! });
      invalidatedEntries.push(source.entry_id);

      // Create lineage record
      const lineageResult = db.query<{ id: number }, any[]>(
        `INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
         VALUES (?, ?, ?, 'primary') RETURNING id`
      ).get(newId, source.id, sessionId);
      if (lineageResult) lineageIds.push(lineageResult.id);

      // Audit log for source invalidation
      db.run(
        `INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
         VALUES ('DELETE', ?, ?, ?, ?, ?, 'rule_based')`,
        [source.id, `Merged into ${newEntryId}`, actorType, actorId, sessionId]
      );
    }

    // Audit log for new merged entry
    db.run(
      `INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
       VALUES ('CREATE', ?, ?, ?, ?, ?, 'rule_based')`,
      [newId, `Merged from ${sourceEntries.map(entry => entry.entry_id).join(', ')}`, actorType, actorId, sessionId]
    );

    // State history: every field each source's retirement changed (CP-stm-091 C3), then the merged entry's
    // creation row, all with one timestamp taken after the merged INSERT and every source retirement.
    const at = journalTimestamp(db);
    for (const retired of retiredImages) {
      journalImageChanges(db, {
        stateEntryId: retired.id, before: retired.before, after: retired.after, at,
        reason: `merged into ${newEntryId}`,
        actorType, actorId, sessionId,
        order: RETIREMENT_FIELD_ORDER,
      });
    }
    const creationRow = db.run(
      `INSERT INTO state_history (state_entry_id, action, sequence_number, field_changed, new_value, actor_type, actor_id, session_id, created_at)
       VALUES (?, 'WRITE', 1, 'content', ?, ?, ?, ?, ?)`,
      [newId, input.content, actorType, actorId, sessionId, at]
    );
    // CP-stm-104: the creation row is its own write.
    stampWriteId(db, [creationRow.lastInsertRowid]);

    const stored = storeStateInline(db, stateRoute, { rowid: newId, sourceText: input.content, produced, path: 'scalar' });
    if (stored && !stored.stored && stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
      db.run("UPDATE state_entries SET embedding_status='pending' WHERE id=?", [newId]);
    }
    const embeddingNote = pendingEmbeddingNote(db, embeddingProvider, stored, produced);

    // CP-stm-087 S09: the merged result row joins the word-coverage store (sources' validity changes need no posting work).
    maintainWrittenCoverage(db, [newId]);

    // CP-027: Increment backup_change_counter for change detection
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    db.exec('COMMIT');

    // CP-stm-128 §3.3: every merge lists the entries whose links name a source, first after COMMIT (never throws).
    const linked = linkedFrom(db, sourceEntries.map(source => ({ entry_id: source.entry_id })));

    samsDebug.info('write', 'sams_merge executed', { newEntryId, sourceCount: input.source_entry_ids.length, mergeGeneration });

    // CP-stm-128: links before embedding; the merge warning, set below, follows them.
    const result: MergeOutput = placeLinksKey<MergeOutput>({
      new_entry_id: newEntryId,
      source_entries_invalidated: invalidatedEntries,
      merge_generation: mergeGeneration,
      lineage_ids: lineageIds,
      compact_summary_status: summary.status,
      ...(input.different_subject === undefined ? {} : { subject_continues: input.different_subject !== true }),
      warnings: summary.warnings,
      ...(embeddingNote ? { embedding: embeddingNote } : {}),
    }, finishLinks(linkPlan, linked, { entry_id: newEntryId, version: 1 }));

    // Attach warning if applicable
    if (warning) {
      result.warning = warning;
    }

    // Emit warning if merge_generation >= 3 (§4.1 step 7)
    if (mergeGeneration >= 3) {
      result.warning = result.warning ?? {
        type: 'HIGH_MERGE_GENERATION',
        details: `merge_generation = ${mergeGeneration} — consider reviewing merge chain for information loss`,
      };
    }

    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ─── Helpers ────────────────────────────────────────────────

function deriveTitle(content: string): string {
  const firstLine = content.split('\n')[0].trim();
  return firstLine.length > 120 ? firstLine.substring(0, 120) : firstLine;
}

function unionSourceArrays(sources: (string | null)[]): string[] {
  const values = new Set<string>();
  for (const source of sources) {
    if (source === null) continue;
    const decoded: unknown = JSON.parse(source);
    if (!Array.isArray(decoded) || decoded.some(value => typeof value !== 'string')) {
      throw new ValidationError('Stored tags/triggers must be JSON string arrays', 'source_entry_ids');
    }
    for (const value of decoded) values.add(value);
  }
  return [...values];
}
