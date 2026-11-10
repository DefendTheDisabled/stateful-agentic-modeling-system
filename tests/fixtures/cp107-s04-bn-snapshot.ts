/** Read-only common-v1 snapshot. The evidence launcher supplies either committed 47085def or the candidate. */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const source = resolve(process.argv[2]), scratch = resolve(process.argv[3]);
const load = (path: string) => import(pathToFileURL(join(source, path)).href);
const roots = await load('src/embedding/broker/runtime-root.ts');
const constants = await load('src/embedding/broker/constants.ts');
const production = await load('src/embedding/broker/production.ts');
const factory = await load('src/write/embedding.ts');
const selection = await load('src/embedding/default-selection.ts');
const runtime = [];
for (const platform of ['win32', 'linux']) for (const env of [{}, { XDG_STATE_HOME: '' },
  { XDG_STATE_HOME: join(scratch, 'xdg') }, { LOCALAPPDATA: join(scratch, 'local') }]) {
  runtime.push(roots.resolveRuntimeDirectoryWithBranch(env, platform, join(scratch, 'home')));
}
const describe = (provider: any) => ({ class: provider.constructor.name, modelId: provider.modelId, dimensions: provider.dimensions,
  embeddingMode: provider.embeddingMode, startRefusal: provider.startRefusal, localUnavailable: provider.localUnavailable });
const providers = [true, false].map(enabled => {
  const pair = factory.createEmbeddingProvider({ embedding_broker_enabled: enabled, embedding_device: 'webgpu',
    embedding_broker_execution_provider: 'webgpu', embedding_mode: 'gpu', embedding_broker_idle_shutdown_ms: 300000 }, { modelsRoot: join(scratch, 'absent-models') });
  return { foreground: describe(pair.foreground), background: describe(pair.background), same: pair.foreground === pair.background };
});
const facts = selection.readDefaultSelectionFacts('win32', { runtimeRoot: join(scratch, 'no-facts'), hostname: 's04-bn-fixture',
  nowMs: 2000000000000, uptimeSeconds: 600, read: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
console.log('S04_BN ' + JSON.stringify({ runtime, models: constants.resolveModelsRoot(),
  composition: production.composeProductionBroker({ executionProvider: 'webgpu', embeddingMode: 'gpu', idleShutdownMs: 300000,
    modelsRoot: join(scratch, 'absent-models') }), providers, facts }));
