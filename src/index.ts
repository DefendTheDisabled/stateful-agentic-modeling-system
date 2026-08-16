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
export { NomicEmbeddingProvider, MockEmbeddingProvider, createEmbeddingProvider } from './write/embedding.js';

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
