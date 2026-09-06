/**
 * SAMS — Stateful Agentic Modeling System
 * Main entry point. Re-exports all public interfaces.
 */

// Types
export * from './types.js';

// Constants
export * from './constants.js';

// Errors
export * from './errors.js';

// Utilities
export { cosineSimilarity, normalizeVector } from './utils/math.js';
export { sanitizeFTS5Query, buildFTS5MatchExpr } from './utils/fts5.js';
export { effectiveConfidence, statusMultiplier, epistemicStatusMap } from './utils/scoring-helpers.js';

// Core
export { openDatabase, openReadonly, openInternal, loadExtensions, setPageSize } from './core/database.js';
export { applySchema, applyVecSchema, verifySchema } from './core/schema.js';
export { runMigrations, initializeProjectDatabase } from './core/migrations.js';
export { openFederation, registerProject, getRegisteredProjects } from './core/federation.js';

// Write Path (Module 2)
export { writeEntry, updateEntry, supersedeEntry, mergeEntries } from './write/tools.js';
export { checkAUDN } from './write/audn.js';
export { processWritePipeline } from './write/pipeline.js';
// CP-063 Phase D — `NomicEmbeddingProvider` is deliberately NOT re-exported here.
//
// This barrel is a host-facing public path, and a value re-export is a static edge: it would
// pull `write/embedding-core.ts`, and with it ONNX Runtime, into the graph of anything that
// imports the package root (§7.3's `src/index.ts` row). A type-only re-export would not help
// — it is erased at runtime but is still a specifier node the purity walker traverses
// (evidence §23.4), which is why the broker's client path declares its provider shape
// structurally rather than importing it.
//
// The in-process rollback surface (§14.2) is preserved and explicit: `createEmbeddingProvider`
// returns `InProcessEmbeddingProvider`, which loads the core on first use by dynamic import.
// A consumer that genuinely wants the model class imports `write/embedding-core.js` directly
// and thereby states that it is taking on model residency.
export { MockEmbeddingProvider, InProcessEmbeddingProvider, createEmbeddingProvider } from './write/embedding.js';

// Scoring (Module 3)
export {
  computeRawBaseScore, computeContentGate,
  computeBaseScore, computeImportanceScore, computePhaseBoost, computeStatusMultiplier,
} from './scoring/relevance.js';
export { computeStability, computeRetrievalStrength, computeHybridDecay } from './scoring/accessibility.js';
export { reinforceConfidence, contradictConfidence, accessBoostConfidence, consolidateConfidence } from './scoring/confidence.js';
export { buildScoringCTE } from './scoring/cte.js';

// Read Path (Module 4)
export { hybridSearch } from './read/search.js';
export { getState, executeSamsSQL } from './read/tools.js';
export { rateRetrieval } from './read/feedback.js';

// Injection (Module 5)
export { getContext } from './injection/pipeline.js';
export { fillTier2Budget, applyMMR } from './injection/budget.js';
export { formatInjection } from './injection/formatting.js';
export { checkReintroduction } from './injection/reintroduction.js';
export { normalizeForHashing } from './injection/anti-feedback.js';

// Activation (Module 6)
export { checkActivation } from './activation/engine.js';
export { detectStimulus, buildSlidingWindowQuery } from './activation/stimulus.js';
export { scoreActivation } from './activation/scoring.js';

// Lifecycle (Module 7)
export { shouldRunMaintenance, runProgrammaticMaintenance, getMaintenanceCandidates } from './lifecycle/maintenance.js';
export { updateCoactivation, getRelatedEntries } from './lifecycle/coactivation.js';
export { checkFalseCoherence, identifyArchivalCandidates } from './lifecycle/archival.js';

// Plugin (Module 8)
export { registerPlugin } from './plugin/index.js';
export { SessionManager } from './plugin/session.js';
export { MessageHandler } from './plugin/message.js';
export { startMCPBridge } from './plugin/mcp-bridge.js';

// Session Access Layer (§5.8)
export {
  openSessionDb, sessionList, sessionRead, sessionSearch, sessionInfo,
} from './session/session-access.js';
export {
  processSessionBatch, indexSessionPart, reconcileMissingSessionMessages, chunkMessage, generateContentPreview, cleanupOrphanedEmbeddings,
} from './session/session-embeddings.js';
export type { PartEventPayload, ReconcileMissingSessionMessagesResult } from './session/session-embeddings.js';

// Migration (Module 9)
export { bootstrapProject } from './migration/bootstrap.js';
export { segmentMarkdown, classifySegment, writeMigrationEntry } from './migration/migrator.js';
export { exportToMarkdown } from './migration/export.js';
