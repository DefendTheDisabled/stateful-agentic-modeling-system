/**
 * SAMS Error Types
 * Custom error classes for distinct failure modes in the SAMS pipeline.
 */

/** Optimistic concurrency conflict — version mismatch on sams_update (§4.1) */
export class VersionConflictError extends Error {
  readonly expected_version: number;
  readonly actual_version: number;

  constructor(entry_id: string, expected: number, actual: number) {
    super(
      `VERSION_CONFLICT: Expected version ${expected}, found version ${actual} for entry ${entry_id}. Re-read entry and retry.`
    );
    this.name = 'VersionConflictError';
    this.expected_version = expected;
    this.actual_version = actual;
  }
}

/** AUDN processing failure — similarity check or dedup logic error (§4.3) */
export class AudnError extends Error {
  readonly phase: string;

  constructor(message: string, phase: string) {
    super(`AUDN error during ${phase}: ${message}`);
    this.name = 'AudnError';
    this.phase = phase;
  }
}

/** Injection budget overflow — token budget exceeded (§6.4) */
export class BudgetExceededError extends Error {
  readonly budget: number;
  readonly actual: number;

  constructor(budget: number, actual: number) {
    super(`Budget exceeded: ${actual} tokens used, budget was ${budget}`);
    this.name = 'BudgetExceededError';
    this.budget = budget;
    this.actual = actual;
  }
}

/** Input validation failure — malformed tool input or constraint violation */
/** CP-stm-104 §3.6: a refused sams_finding call; the message is the agent-visible refusal itself (finding-text.ts). */
export class FindingRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FindingRefusedError';
  }
}

export class ValidationError extends Error {
  readonly field: string;

  constructor(message: string, field: string) {
    super(`Validation error on field '${field}': ${message}`);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/** Embedding generation failure — model unavailable, timeout, or inference error (§4.5) */
export class EmbeddingError extends Error {
  readonly cause_type: 'timeout' | 'model_unavailable' | 'inference_error';

  constructor(message: string, cause_type: 'timeout' | 'model_unavailable' | 'inference_error') {
    super(`Embedding error (${cause_type}): ${message}`);
    this.name = 'EmbeddingError';
    this.cause_type = cause_type;
  }
}

/** Entry has been superseded — cannot update (§4.1) */
export class EntrySupersededError extends Error {
  readonly entry_id: string;
  readonly superseded_by: string | null;
  readonly superseded_via: 'supersede' | 'merge' | null;

  constructor(entry_id: string, superseded_by: string | null, via: 'supersede' | 'merge' | null = superseded_by ? 'supersede' : null) {
    super(superseded_by
      ? via === 'merge'
        ? `Entry ${entry_id} was merged into ${superseded_by}. Retrieve it before deciding whether your change still applies.`
        : `Entry ${entry_id} has been superseded by ${superseded_by}. Retrieve it before deciding whether your change still applies.`
      : `Entry ${entry_id} is no longer current. No usable replacement pointer is available; retrieve the entry to inspect its recorded state and lineage before deciding whether your change still applies.`);
    this.name = 'EntrySupersededError';
    this.entry_id = entry_id;
    this.superseded_by = superseded_by;
    this.superseded_via = via;
  }
}

/** Protected entries cannot be merged (§4.7) */
export class ProtectedEntryError extends Error {
  readonly protected_entries: { entry_id: string; preserve_until: string | null; reason: 'preserve_until' | 'always_loaded' }[];

  constructor(entries: { entry_id: string; preserve_until: string | null; reason: 'preserve_until' | 'always_loaded' }[]) {
    super(`Cannot merge protected entries: ${entries.map(e => e.reason === 'preserve_until'
      ? `${e.entry_id} (preserve_until ${e.preserve_until}; merge after that date, or move it into the past with sams_update)`
      : `${e.entry_id} (always-loaded; change its injection_priority with sams_update first if merging is intended)`).join(', ')}`);
    this.name = 'ProtectedEntryError';
    this.protected_entries = entries;
  }
}

/** SQL security violation in sams_sql (§5.1) */
export class SqlSecurityError extends Error {
  readonly violation: string;

  constructor(message: string, violation: string) {
    super(`SQL security violation (${violation}): ${message}`);
    this.name = 'SqlSecurityError';
    this.violation = violation;
  }
}

/** General SAMS operational error — includes error code for programmatic handling */
export class SAMSError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SAMSError';
    this.code = code;
  }
}

/** CP-stm-094 A: why an explicitly selected federation workspace cannot be opened. */
export type FederationRootProblem = 'missing_root' | 'root_not_directory' | 'root_unreadable' | 'marker_not_directory';

/**
 * CP-stm-094 A: the selected federation workspace is unusable. The opener never creates a
 * missing workspace tree, so this is terminal for that selection: no other root is tried.
 */
export class FederationRootError extends SAMSError {
  readonly problem: FederationRootProblem;
  readonly root: string;

  constructor(problem: FederationRootProblem, root: string, detail: string) {
    super('FEDERATION_ROOT_UNAVAILABLE', `${detail} (${root})`);
    this.name = 'FederationRootError';
    this.problem = problem;
    this.root = root;
  }
}

/**
 * CP-stm-094 A: an own-registration-dependent federation mutation while this window has no
 * confirmed active registration (own UUID, active, at this path). Reads, local state and other
 * targets are unaffected.
 */
export const FEDERATION_REGISTRATION_REQUIRED = 'FEDERATION_REGISTRATION_REQUIRED';

/**
 * CP-stm-094 D5: registration at a path whose current claim cannot be resolved automatically.
 * `conflict` is the named refusal route (reserved/fixed claim, legacy identity without a UUID, or
 * a claim the file at its path still carries); `deferred` means the identity evidence was
 * unreadable/busy or changed under observation, and is retried later. Neither transfers links,
 * rekeys a database or takes over a claim.
 */
export class FederationIdentityError extends SAMSError {
  readonly disposition: 'conflict' | 'deferred';
  readonly path: string;
  readonly claimedId: string;
  readonly requestingId: string;
  readonly observedId: string | null;

  constructor(
    disposition: 'conflict' | 'deferred',
    detail: { path: string; claimedId: string; requestingId: string; observedId: string | null; reason: string },
  ) {
    super(
      disposition === 'conflict' ? 'FEDERATION_IDENTITY_CONFLICT' : 'FEDERATION_IDENTITY_DEFERRED',
      `${detail.reason} (path ${detail.path}; registered ${detail.claimedId}; requesting ${detail.requestingId}`
        + `; observed ${detail.observedId ?? 'none'})`,
    );
    this.name = 'FederationIdentityError';
    this.disposition = disposition;
    this.path = detail.path;
    this.claimedId = detail.claimedId;
    this.requestingId = detail.requestingId;
    this.observedId = detail.observedId;
  }
}

/** CP-stm-096 P7: a content_edits call refused before anything is written. The message carries the CONTENT_EDIT prefix. */
export type ContentEditProblem = 'not_found' | 'ambiguous' | 'overlap' | 'invalid' | 'empty_result';
export interface ContentEditErrorDetails {
  problem: ContentEditProblem;
  /** 1-based; null for list-level problems. */
  edit: number | null;
  other_edit?: number;
  matches?: number;
  occurrences?: Array<{ before: string; after: string }>;
  near_match?: string;
  failed_edits?: number[];
}
export class ContentEditError extends Error {
  readonly problem: ContentEditProblem;
  readonly edit: number | null;                                // 1-based; null for list-level problems
  readonly other_edit?: number;                                // overlap
  readonly matches?: number;                                   // ambiguous
  readonly occurrences?: Array<{ before: string; after: string }>; // ambiguous, ≤ 3
  readonly near_match?: string;                                // not_found
  readonly failed_edits?: number[];                            // not_found / ambiguous: every edit that failed to locate

  constructor(message: string, details: ContentEditErrorDetails) {
    super(message);
    this.name = 'ContentEditError';
    this.problem = details.problem;
    this.edit = details.edit;
    if (details.other_edit !== undefined) this.other_edit = details.other_edit;
    if (details.matches !== undefined) this.matches = details.matches;
    if (details.occurrences !== undefined) this.occurrences = details.occurrences;
    if (details.near_match !== undefined) this.near_match = details.near_match;
    if (details.failed_edits !== undefined) this.failed_edits = details.failed_edits;
  }
}


/** A validated statement failed at SQLite execution, not at a policy boundary. */
export class SqlExecutionError extends Error {
  constructor(message: string) {
    super(`SQL error: ${message}`);
    this.name = 'SqlExecutionError';
  }
}

/** Migration processing failure (§9.4) */
export class MigrationError extends Error {
  readonly phase: string;
  readonly source_file: string | null;

  constructor(message: string, phase: string, source_file?: string) {
    super(`Migration error during ${phase}: ${message}`);
    this.name = 'MigrationError';
    this.phase = phase;
    this.source_file = source_file ?? null;
  }
}
