/** H4's synthetic peer. The assertion Map is the only caller; never open a Location for C. */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyConnectionPragmas, FinalizingDatabase } from '../../core/database.js';
import { openFederation, registerProject } from '../../core/federation.js';
import { assertNoUnbackedUpgrade } from '../../core/migration-gate.js';
import { initializeProjectDatabase } from '../../core/migrations.js';
import { processFile } from '../../files/indexer.js';
import { FileScope } from '../../files/scope.js';
import { executeFileSearchAsync } from '../../files/search.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../files/source-state.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { Activation } from './activation.js';

const id = 'c1070000-0000-4000-8000-0000000000c3';
const fixtureName = 'h4-search-reader.md';
const content = 'h4quillon synthetic co-tenancy reader fixture';

export function seedSearchReaderPeer(ledgerRoot: string) {
  if (realpathSync(ledgerRoot).toLowerCase() !== resolve(ledgerRoot).toLowerCase()) throw new Error('H4 peer directory is redirected');
  const root = join(ledgerRoot, 'search-peer');
  mkdirSync(root); // Fresh exclusive fixture. Never reopen or rewrite an existing peer.
  mkdirSync(join(root, '.state'));
  const path = join(root, '.state', 'sams.db');
  writeFileSync(join(root, fixtureName), content, { flag: 'wx' });
  const db = new FinalizingDatabase(path, { create: true });
  try {
    // Release item D: classify the file before any write-affecting pragma or migration. A new file passes.
    assertNoUnbackedUpgrade(db, path);
    applyConnectionPragmas(db);
    if (!initializeProjectDatabase(db).migrationResult.success) throw new Error('H4 fixture schema did not initialize');
    db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('project_uuid',?),('project_name',?)").run(id, 'h4-reader-peer');
    const scope = new FileScope({ file_include_patterns: ['**/*.md'] });
    const { file_category_suffixes, file_authority_patterns, file_index_code_extensions } = scope.config;
    const producer = attachFileProducer(db, scope, { startup: true });
    const result = processFile(db, root, fixtureName, file_category_suffixes, file_authority_patterns, file_index_code_extensions, null, { scope, producer });
    if (result.outcome !== 'indexed') throw new Error(`H4 fixture did not index its seed: ${result.outcome}`);
    publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
    if (!publishFileSourceReady(db, producer)) throw new Error('H4 fixture did not publish its source receipt');
  } finally { db.close(true); }
  const federation = openFederation(root);
  try { registerProject(federation, id, root, 'h4-reader-peer'); } finally { federation.close(true); }
  return { path, async search(activation: Activation, state: SAMSPluginState) {
    const reader = state.host?.searchReader;
    if (!reader || !state.db) return false;
    const fed = new FinalizingDatabase(join(root, '.sams', 'federation.db'), { readonly: true });
    try {
      fed.exec('PRAGMA query_only=ON');
      const out = await activation.run('tool:file_search', () => executeFileSearchAsync(state.db!,
        { query: 'h4quillon', project_ids: [id] }, null, { project_id: 'h4-home', root: state.projectPath }, fed,
        state.resolvedConfig, undefined, undefined, { reader, signal: activation.abort.signal }));
      return out.results.length === 1 && out.results[0]?.file_path === fixtureName && out.results[0]?.chunk_content === content
        && out.sources?.searched[0]?.project_id === id && !out.sources.not_searched?.length;
    } finally { fed.close(true); }
  } };
}
