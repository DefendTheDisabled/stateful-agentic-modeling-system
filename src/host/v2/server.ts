import type { Context, Plugin } from '@sams/opencode-v2';
import { join } from 'node:path';
import type { EmbeddingProvider } from '../../types.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../plugin/index.js';
import { Activation } from './activation.js';
import { capabilities } from './capabilities.js';
import { resolveConfig, type ConfigSource } from '../../plugin/config.js';
import type { EmbeddingConfigLayers } from '../../embedding/setup/plan.js';
import { admitStoredSchemas } from './admission.js';
import { configuredModelAbsence } from './model-availability.js';
import type { StatusHostView } from '../../types.js';
import { resolvePaths } from './paths.js';
import { debugSink } from './debug-sink.js';
import { registerCotenancyProbe } from './cotenancy-probe.js';
import { registerTools } from './tools.js';
import { registerShaping } from './shaping.js';
import { registerWork } from './work.js';
import { registerEvents } from './events.js';
import { acquireConfiguredRoster } from './roster.js';
import { registerDelegation } from './delegation.js';
import { registerTemplates, validateStateManagerOverrides } from './templates.js';
import { registerCompaction } from './compaction.js';
import { registerOutage } from './outage.js';
import { SAMSError } from '../../errors.js';
import { projectRootsPolicy, containedFederationRoot, isUnsafeProjectLocation, accountHomes, storageAdmission } from './project-roots.js';
import { SAMS_OFF_LOG, coreLogDirectory, logSamsOffOnce, serviceLogFile } from './service-log.js';
import { bindDatabaseAdmission } from '../../core/remote-admission.js';
import { FROZEN_TOAST_PAYLOADS } from '../../core/embedding-health.js';
import type { PluginOptionName } from './rpc.js';
import { sessionDatabase } from './session-db.js';
import { createSessionIndexer, indexStatus } from './session-index.js';
import type { SessionIndexRunner } from '../../session/session-index-run.js';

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
    const host = capabilities(activation, config => { sink = debugSink(paths.config, config.debug || config.debug_verbose); });
    const bulk=sessionDatabase(context.app.channel,paths.environment);
    activation.own('session-bulk-reader',()=>bulk.close());
    let nativeRunner: SessionIndexRunner | undefined;
    const sessionRuntime=host.sessionRuntime!;
    host.sessionRuntime=input=>{ const value=sessionRuntime(input); nativeRunner=value.runner; return value; };
    // Cross-project write targets now close with their last call-scoped holder. Cleanup drains this activation's
    // calls before shutdown; a module-wide close here would instead invalidate a peer Location's live hold.
    host.releaseTargetCache = () => {};
    const outage = await registerOutage(context, activation);
    const pluginOptions = context.options ?? {};
    const roots = projectRootsPolicy(pluginOptions);
    const invalidOptions: PluginOptionName[] = [...roots.invalidOptions];
    let federationRoot: string | false = false;
    if (roots.contained || Object.hasOwn(pluginOptions, 'federationRoot')) {
      try {
        federationRoot = containedFederationRoot(pluginOptions);
      } catch { invalidOptions.push('federationRoot'); }
    }
    try { validateStateManagerOverrides(pluginOptions.stateManager); } catch { invalidOptions.push('stateManager'); }
    // Release item M (K-03): each K-03 refusal (options, roots, home/drive root, storage) also leaves one line
    // in the service's own log, for headless runs. The newer-database refusal stays toast-only.
    const logFile = serviceLogFile(coreLogDirectory(options.environment ?? process.env), context.app?.channel);
    const logOff = (reason: keyof typeof SAMS_OFF_LOG, message: string) => logSamsOffOnce(logFile, `${reason}\0${paths.project}`, message);
    if (invalidOptions.length) {
      outage.disable('disabled:invalid_options', invalidOptions.sort());
      logOff('invalid', SAMS_OFF_LOG.invalid(paths.project, invalidOptions));
      return activation.cleanup;
    }
    const refusal = roots.refusal(paths.project);
    if (refusal !== null) {
      outage.disable('disabled:outside_project_roots');
      const reason = refusal === 'invalid' ? 'outside' : refusal;
      logOff(reason, SAMS_OFF_LOG[reason](paths.project));
      return activation.cleanup;
    }
    // Release item M (K-03): never a home folder or a drive/filesystem root, even inside a
    // named root. Like the root check, this precedes every SAMS config read and write.
    const homes = [...new Set([paths.home, ...accountHomes(options.environment ?? process.env)])];
    if (isUnsafeProjectLocation(paths.project, homes)) {
      outage.disable('disabled:unsafe_project_location');
      logOff('unsafe', SAMS_OFF_LOG.unsafe(paths.project));
      return activation.cleanup;
    }
    // The same rule for every database or backup SAMS opens by path, registered federation peers included.
    const admitStorage = storageAdmission(roots, homes);
    const sources: ConfigSource[] = [];
    const ignoredKeys: string[] = [];
    host.resolvedConfig = resolveConfig(paths.project, paths.environment, { persist: false, sources,
      homeOnlyPaths: roots.contained, ignoredKeys });
    if (roots.contained) host.resolvedConfig.federation_root = federationRoot;
    try {
      // Release item M: SAMS writes .state/.gitignore beside the database, so the folder itself is admitted first.
      // Here rather than in admitStoredSchemas, whose source the rollback packets pin.
      if (roots.contained) admitStorage(join(paths.project, '.state'));
      admitStoredSchemas(paths.project, host.resolvedConfig, paths.environment, roots.contained ? admitStorage : undefined);
    }
    catch (error) {
      if (!(error instanceof SAMSError)) throw error;
      if (error.code === 'NEWER_SAMS_DATABASE') outage.refuseNewerDatabase();
      else if (error.code === 'OUTSIDE_PROJECT_ROOTS') { outage.disable('disabled:outside_project_roots'); logOff('storageOutside', SAMS_OFF_LOG.storageOutside(paths.project)); }
      else if (error.code === 'UNSAFE_PROJECT_LOCATION') { outage.disable('disabled:unsafe_project_location'); logOff('storageUnsafe', SAMS_OFF_LOG.storageUnsafe(paths.project)); }
      else throw error;
      // Keep only the warning carrier alive for late/reconnecting TUI clients.
      // No initializer, provider, tools, work handlers or project writes run.
      return activation.cleanup;
    }
    outage.admit();
    await registerTemplates(context, activation, pluginOptions.stateManager, host.resolvedConfig.state_manager_definition);
    const availability = options.embeddingProvider === undefined ? configuredModelAbsence(host.resolvedConfig)
      : { provider: options.embeddingProvider, modelWork: options.embeddingProvider !== null };
    const embeddingProvider = availability.provider;
    host.modelWork = availability.modelWork;
    if (!availability.modelWork && embeddingProvider?.setup_action) {
      outage.local(FROZEN_TOAST_PAYLOADS['entered:operator_change'], undefined, embeddingProvider.setup_action);
    }
    const statusHostView: StatusHostView = {
      searchReader: host.searchReader?.status,
      sessionPipeline: { host: 'v2', indexing: 'active', observation: 'Native v2 text-only background indexing; search admits reconciled homes only.' },
      sessionIndexing: { active: true, existing_indexes: 'writable', observation: 'Imported coordinates reconcile once per project; no remote writes from search.' },
      sessionReconciliation: db=>indexStatus(db)??{state:'not yet reconciled on v2'},
      configuration: { mode: 'read-only', sources,
        ...(ignoredKeys.length ? { ignored_keys: ignoredKeys.sort(),
          ignored: `Ignored in this OpenCode home: ${ignoredKeys.join(', ')} (set only by the home's SAMS configuration).` } : {}),
        observation: 'SAMS reads sams.json on OpenCode v2 without writing it. Missing keys take defaults or higher-priority layers; invalid present values are not diagnosed here.' },
    };
    const state = initializePlugin({ projectPath: paths.project, environment: paths.environment,
      embeddingProvider, host,
      onLocalBrokerNotice: kind => outage.local(FROZEN_TOAST_PAYLOADS[kind === 'unavailable'
        ? 'entered:broker_may_recover' : 'cleared:broker_may_recover']),
      acquireConfiguredRoster: () => acquireConfiguredRoster(context, 2000, activation.abort.signal) });
    activation.own(`runtime:${state.dbPath}`, () => shutdownPlugin(state));
    const indexer=createSessionIndexer(state,activation,()=>bulk.get()); Object.assign(nativeRunner!,indexer);
    if (roots.contained) for (const db of [state.db, state.readDb, state.internalDb, state.federationDb, state.federationReadDb]) {
      if (db) bindDatabaseAdmission(db, admitStorage);
    }
    // Stop the live watcher before draining any handler that may be using its DB.
    activation.register(() => state.fileWatcher?.stop());
    registerCotenancyProbe(activation, state, paths.home);
    // CP-stm-097 B: model setup re-reads the same layers, the same way, when it is called; nothing runs here.
    const modelSetup = { environment: paths.environment, layers: () => {
      const embeddingLayers: { value?: EmbeddingConfigLayers } = {};
      resolveConfig(paths.project, paths.environment, { persist: false, sources: [], homeOnlyPaths: roots.contained, ignoredKeys: [], embeddingLayers });
      return embeddingLayers.value!;
    }, projectRoots: { include: pluginOptions.projectRoots, exclude: pluginOptions.projectRootsExclude } };
    await registerTools(context, activation, state, paths.environment, statusHostView, bulk, modelSetup);
    await registerShaping(context, activation, state);
    await registerCompaction(context, activation);
    const work = await registerWork(context, activation, state);
    const delegation = await registerDelegation(context, activation, state);
    registerEvents(context, activation, { ...work, manager: state.sessionManager, created: delegation.created,
      knownSession:id=>work.knownSession(id) || !!state.db!.query('SELECT 1 FROM session_index_directories WHERE session_id=? AND directory_key IS NOT NULL').get(id),
      index:id=>indexer.changed(id) });
    // Install the live subscriber before the first catch-up, including a recovery-flight handoff.
    activation.schedule('session-index-startup',100,()=>{indexer.start('startup');});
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
