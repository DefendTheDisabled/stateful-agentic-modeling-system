import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { initializePlugin, shutdownPlugin } from '../../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../../src/write/embedding.js';
import { AttributedMockEmbeddingProvider } from '../../fixtures/cp106-vectors.js';

export function fixture(label: string, debug = false) {
  const root = createIsolatedTestDir(label);
  const directory = join(root, 'project');
  const config = join(root, 'selected-home');
  mkdirSync(directory, { recursive: true });
  mkdirSync(config, { recursive: true });
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config };
  writeFileSync(join(directory, 'sams.json'), JSON.stringify({ federation_root: false, debug, file_include_patterns: [] }));
  return { root, directory, config, environment };
}

export function start(f: ReturnType<typeof fixture>, provider: MockEmbeddingProvider | null = null,
  record: Activation['record'] = () => {}, drainMs = 100) {
  const activation = new Activation(f.directory, record, drainMs);
  const host = capabilities(activation, () => {});
  const state = initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: provider, host });
  activation.own(`runtime:${state.dbPath}`, () => shutdownPlugin(state));
  activation.register(() => state.fileWatcher?.stop());
  return { activation, host, state, db: state.db! };
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function gatedProvider(signal?: AbortSignal) {
  const entered = deferred();
  const gate = deferred();
  const provider = new AttributedMockEmbeddingProvider();
  const embed = provider.embedDocumentBatch.bind(provider);
  provider.embedDocumentBatch = async texts => {
    entered.resolve();
    signal?.addEventListener('abort', () => gate.resolve(), { once: true });
    await gate.promise;
    return embed(texts);
  };
  return { provider, entered, gate };
}
