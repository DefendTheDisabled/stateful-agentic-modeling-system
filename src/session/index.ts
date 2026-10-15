/**
 * Session Access Layer — Module Exports (§5.8)
 *
 * Provides hybrid search over OpenCode session history.
 * Session tools are SAMS plugin tools, replacing standalone session-tools MCP server.
 */

export {
  openSessionDb,
  resolveOpenCodeDbPath,
  resolveOpenCodeProjectId,
  getLatestUserAgent,
  getSessionParentStatus,
  sessionList,
  sessionRead,
  sessionSearch,
  sessionInfo,
} from './session-access.js';

export {
  processSessionBatch,
  indexSessionPart,
  createRealtimeIndexGate,
  reconcileMissingSessionMessages,
  chunkMessage,
  generateContentPreview,
  cleanupOrphanedEmbeddings,
} from './session-embeddings.js';
export type { PartEventPayload, ReconcileMissingSessionMessagesResult } from './session-embeddings.js';

// CP-stm-086 D12/D14: the session-index background run.
export { createSessionIndexRunner, SESSION_INDEX_LAST_RUN_KEY } from './session-index-run.js';
export type {
  SessionIndexRunner,
  SessionIndexRunStarter,
  SessionIndexRunStart,
  SessionIndexRunTrigger,
  SessionIndexRunSummary,
} from './session-index-run.js';
