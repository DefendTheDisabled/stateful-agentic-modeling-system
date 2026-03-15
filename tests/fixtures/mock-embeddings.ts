/**
 * Mock Embeddings — Deterministic 768-dim Float32Array vectors for test entries.
 * Generated with a seeded pseudo-random approach for reproducibility.
 */

/**
 * Generate a deterministic 768-dim vector from a seed string.
 * Uses a simple hash-based approach for reproducibility.
 */
function generateDeterministicVector(seed: string, dimensions: number = 768): Float32Array {
  const vec = new Float32Array(dimensions);

  // Simple deterministic hash
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }

  // Fill vector with pseudo-random values based on hash
  for (let i = 0; i < dimensions; i++) {
    hash = ((hash * 1103515245 + 12345) & 0x7fffffff);
    vec[i] = (hash / 0x7fffffff) * 2 - 1; // Range [-1, 1]
  }

  // L2 normalize
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dimensions; i++) {
      vec[i] /= norm;
    }
  }

  return vec;
}

/** Pre-generated embeddings for all 13 golden dataset entries */
export const MOCK_EMBEDDINGS: Record<string, Float32Array> = {
  "test-entry-001": generateDeterministicVector("motion-strategy-summary-judgment"),
  "test-entry-002": generateDeterministicVector("discovery-deadline-march-2026"),
  "test-entry-003": generateDeterministicVector("opposing-counsel-delays-depositions"),
  "test-entry-004": generateDeterministicVector("case-theory-breach-contract-fraud"),
  "test-entry-005": generateDeterministicVector("associate-opus-cross-section-consistency"),
  "test-entry-006": generateDeterministicVector("phase-discovery-approaching-depositions"),
  "test-entry-007": generateDeterministicVector("rejected-arbitration-prefer-jury-trial"),
  "test-entry-008": generateDeterministicVector("opposing-expert-report-inconsistencies"),
  "test-entry-009": generateDeterministicVector("damages-model-lost-profits-consequential"),
  "test-entry-010": generateDeterministicVector("budget-cap-50k-expert-witnesses"),
  "test-entry-011": generateDeterministicVector("witness-list-finalized-depositions"),
  "test-entry-012": generateDeterministicVector("judge-prefers-concise-briefs"),
  "test-entry-013": generateDeterministicVector("privilege-log-needs-updating"),
};

/** Mock prompt embedding for "prepare for upcoming depositions" */
export const MOCK_PROMPT_EMBEDDING = generateDeterministicVector("prepare-for-upcoming-depositions");

/** Export the generator for custom test vectors */
export { generateDeterministicVector };
