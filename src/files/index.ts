/**
 * File Ingestion Pipeline — Module Exports (§3.22, §5.9)
 */

export { FileWatcher } from './watcher.js';
export {
  scanFilesystem,
  computeFileHash,
  upsertManifest,
  deleteFromManifest,
  assignFileCategory,
  assignWriteAuthority,
  inferParserType,
  matchesGlob,
  matchesAny,
} from './manifest.js';
export type { ScanResult } from './manifest.js';
export {
  processFile,
  backfillFileEmbeddings,
  cleanupFileEmbeddingOrphans,
} from './indexer.js';
export {
  MarkdownChunker,
  TypeScriptChunker,
  PythonChunker,
  PlaintextChunker,
  getChunker,
} from './chunkers.js';
export {
  executeFileSearch,
  executeFileSearchAsync,
} from './search.js';
