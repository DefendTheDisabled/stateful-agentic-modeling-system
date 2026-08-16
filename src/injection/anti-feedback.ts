/**
 * Module 5 — Content-Hash Normalization and Deduplication (§4.3, §6.8)
 * Canonical content normalization and hashing shared by live write, migration,
 * injection, and retrieval paths.
 *
 * ⚠ normalizeForHashing is a REAL implementation from Phase 0 — preserved as-is
 */

/**
 * Normalize content for hashing (§4.3, §6.8):
 * - Remove timestamps matching YYYY-MM-DD(THH:MM)?
 * - Strip leading/trailing whitespace per line and rejoin with newlines
 * - Collapse remaining whitespace and trim the final result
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
