/**
 * Module 5 — Anti-Feedback Loop Protection (§6.8)
 * Content normalization, hashing, XML marker wrapping, and feedback loop detection.
 *
 * ⚠ normalizeForHashing is a REAL implementation from Phase 0 — preserved as-is
 * ⚠ XML content escaping MUST prevent premature marker termination
 * ⚠ All three SAMS marker types are ICM-protected (HM-XM-003)
 */

import { ANTI_FEEDBACK_COSINE_THRESHOLD } from '../constants.js';

/**
 * Normalize content for hashing (§4.3, §6.8):
 * - Collapse whitespace
 * - Strip leading/trailing whitespace per line
 * - Remove timestamps matching YYYY-MM-DD(THH:MM)?
 *
 * Phase 0 implementation — preserved as-is.
 */
export function normalizeForHashing(content: string): string {
  return content
    .replace(/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/g, '')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compute SHA-256 content hash of normalized content (§6.8).
 *
 * Uses normalizeForHashing before hashing to prevent
 * formatting-only differences from evading dedup.
 */
export function computeContentHash(content: string): string {
  const normalized = normalizeForHashing(content);
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(normalized);
  return hasher.digest('hex');
}

/**
 * Escape XML-significant characters in content body (§6.8).
 * Prevents premature marker termination when content contains
 * literal `</sams:state>` or similar strings.
 *
 * The structural markers themselves are NOT escaped.
 */
export function escapeXmlContent(content: string): string {
  return content
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Attributes for the <sams:state> wrapping marker */
export interface AntiLoopAttrs {
  injectionId: string;
  sessionId: string;
  projectId: string;
  entriesLoaded: number;
}

/**
 * Wrap content in <sams:state> anti-feedback loop markers (§6.8).
 *
 * The wrapper uses XML markers that ICM's Tier 0 extraction
 * pattern-matches to skip: <sams:state ... do_not_extract="true">.
 *
 * Content body is XML-escaped to prevent premature termination.
 */
export function wrapAntiLoop(content: string, attrs: AntiLoopAttrs): string {
  const escapedContent = escapeXmlContent(content);
  return (
    `<sams:state injection_id="${attrs.injectionId}" session="${attrs.sessionId}"` +
    ` project="${attrs.projectId}" entries_loaded="${attrs.entriesLoaded}" do_not_extract="true">\n` +
    escapedContent +
    '\n</sams:state>'
  );
}

/**
 * Wrap search/retrieval tool response in <sams:retrieved> markers (§6.8).
 */
export function wrapRetrieved(content: string): string {
  const escapedContent = escapeXmlContent(content);
  return (
    '<sams:retrieved do_not_extract="true">\n' +
    escapedContent +
    '\n</sams:retrieved>'
  );
}

/**
 * Generate a unique injection ID for anti-feedback markers.
 */
export function generateInjectionId(): string {
  return `inj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Detect if content appears to be re-extraction of previously injected content (§6.8b).
 *
 * Checks normalized content hash against injection_log hashes for the current session.
 * Also supports cosine similarity check if embeddings are provided.
 *
 * @returns true if the content appears to be a re-extraction (should be suppressed)
 */
export function detectFeedbackLoop(
  contentHash: string,
  injectedHashes: string[],
  cosineSimilarityToInjected?: number,
): boolean {
  // Check exact hash match
  if (injectedHashes.includes(contentHash)) {
    return true;
  }

  // Check cosine similarity threshold (§6.8: > 0.95)
  if (
    cosineSimilarityToInjected != null &&
    cosineSimilarityToInjected > ANTI_FEEDBACK_COSINE_THRESHOLD
  ) {
    return true;
  }

  return false;
}
