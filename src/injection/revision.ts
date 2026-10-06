/**
 * CP-stm-078 §4.3 - the delivery revision of a state entry.
 *
 * A SHA-256 fingerprint of the entry as delivered: its body text exactly as stored, its
 * `epistemic_status`, and whether `invalid_at` was set. Confidence, tags and other metadata are
 * deliberately outside it (P4), so reinforcement alone never produces a change notice. Unlike
 * `content_hash` (anti-feedback.ts), nothing is normalized: a changed date is a change.
 */

export function computeObservedRevision(
  content: string,
  epistemicStatus: string,
  invalidAt: string | null | undefined,
): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(JSON.stringify([content, epistemicStatus, invalidAt == null ? 0 : 1]));
  return hasher.digest('hex');
}
