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
  reconcileMissingSessionMessages,
  chunkMessage,
  generateContentPreview,
  cleanupOrphanedEmbeddings,
} from './session-embeddings.js';
export type { PartEventPayload, ReconcileMissingSessionMessagesResult } from './session-embeddings.js';
