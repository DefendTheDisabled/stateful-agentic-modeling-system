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
  sessionList,
  sessionRead,
  sessionSearch,
  sessionInfo,
} from './session-access.js';

export {
  processSessionBatch,
  indexSessionPart,
  chunkMessage,
  generateContentPreview,
  cleanupOrphanedEmbeddings,
} from './session-embeddings.js';
export type { PartEventPayload } from './session-embeddings.js';
