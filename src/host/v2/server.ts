import type { Context, Plugin } from '@sams/opencode-v2';
import type { EmbeddingProvider } from '../../types.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../plugin/index.js';
import { closeCachedTargetDbs } from '../../core/federation.js';
import { Activation } from './activation.js';
import { capabilities } from './capabilities.js';
import { resolvePaths } from './paths.js';
import { debugSink } from './debug-sink.js';
import { registerCotenancyProbe } from './cotenancy-probe.js';
import { registerTools } from './tools.js';
import { registerShaping } from './shaping.js';
import { registerWork } from './work.js';
import { registerEvents } from './events.js';
import { acquireConfiguredRoster } from './roster.js';
import { registerDelegation } from './delegation.js';
import { registerTemplates } from './templates.js';
import { registerCompaction } from './compaction.js';
import { registerOutage } from './outage.js';

export interface SetupOptions {
  environment?: NodeJS.ProcessEnv;
  embeddingProvider?: EmbeddingProvider | null;
  /** P1 instrumentation can inspect the real activation without adding production tools. */
  observe?: (activation: Activation, state: SAMSPluginState) => void;
}

export async function setup(context: Context, options: SetupOptions = {}) {
  const paths = resolvePaths(context.location.directory, options.environment);
  let sink = debugSink(paths.config, false);
  const activation = new Activation(`${paths.project}#${context.location.workspaceID ?? ''}`, (event, detail) => sink(event, detail));
  try {
    await registerTemplates(context, activation);
    const host = capabilities(activation, config => { sink = debugSink(paths.config, config.debug || config.debug_verbose); });
    // P1-W2 observes actual cache sharing in both packet layouts. Until that observation,
    // cache close follows the module's ordinary scope; no realm reset is introduced here.
    host.releaseTargetCache = closeCachedTargetDbs;
    await registerOutage(context, activation);
    const state = initializePlugin({ projectPath: paths.project, environment: paths.environment,
      embeddingProvider: options.embeddingProvider, host,
      acquireConfiguredRoster: () => acquireConfiguredRoster(context, 2000, activation.abort.signal) });
    activation.own(`runtime:${state.dbPath}`, () => shutdownPlugin(state));
    // Stop the live watcher before draining any handler that may be using its DB.
    activation.register(() => state.fileWatcher?.stop());
    registerCotenancyProbe(activation, state, paths.home);
    await registerTools(context, activation, state, paths.environment);
    await registerShaping(context, activation, state);
    await registerCompaction(context, activation);
    const work = await registerWork(context, activation, state);
    const delegation = await registerDelegation(context, activation, state);
    registerEvents(context, activation, { ...work, manager: state.sessionManager, created: delegation.created });
    options.observe?.(activation, state);
    sink('setup-complete', { owner: activation.owner, directory: paths.project, dbPath: state.dbPath,
      sessionSource: state.sessionRuntimeUnavailable, ready: activation.ready });
    return activation.cleanup;
  } catch (error) {
    await activation.cleanup();
    throw error;
  }
}

export default { id: 'sams', setup } satisfies Plugin;
