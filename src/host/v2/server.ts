import type { Context, Plugin } from '@sams/opencode-v2';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { EmbeddingProvider } from '../../types.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../plugin/index.js';
import { Activation } from './activation.js';
import { capabilities } from './capabilities.js';
import { hostXdgDir, resolveConfig, type ConfigSource } from '../../plugin/config.js';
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
import { projectRootsPolicy, containedFederationRoot, isUnsafeProjectLocation, accountHomes, storageAdmission, canonicalStoragePath,
  sessionDirectoryAdmission } from './project-roots.js';
import { SAMS_OFF_LOG, coreLogDirectory, logSamsOffOnce, serviceLogFile } from './service-log.js';
import { bindDatabaseAdmission } from '../../core/remote-admission.js';
import { FROZEN_TOAST_PAYLOADS } from '../../core/embedding-health.js';
import type { PluginOptionName } from './rpc.js';
import { sessionDatabase } from './session-db.js';
import { createSessionIndexer, indexStatus } from './session-index.js';
import type { SessionIndexRunner } from '../../session/session-index-contract.js';
import { backupAndUpgrade, premigrationBackupConfig, premigrationBackupDir, premigrationRefusal,
  upgradeFailedRefusal, upgradeMovedRefusal, upgradeRefusedRefusal, upgradeSettled } from '../../lifecycle/premigration-backup.js';
import { isSqliteBusy } from '../../core/short-busy.js';
import { MIGRATION_GATE_REFUSALS, readStoredPlan, type MigrationPlan } from '../../core/migration-gate.js';
import { BoundDir, BoundFsError } from '../../core/bound-fs.js';
import { admittedBackupDestination, positiveProjectUuid, resolveBackupDir, sameSourceLocation, sourceLocation, type AdmittedBackupDestination,
  type SourceLocation } from '../../lifecycle/backup.js';

/** Release item D (round 5): the database was locked by another process (its upgrade, or a program holding it). */
function databaseBusyMessage(dbPath: string): string {
  return `SAMS could not read ${dbPath}: another program has it locked (another OpenCode upgrading it, or a program `
    + 'holding it open). Nothing was changed. Close that program, or wait for the other OpenCode to finish, then restart OpenCode.';
}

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
    // SAMS-02: the session tools reach a session only when its recorded folder passes this home's opt-in: the activation
    // test, after a disk-free check that the folder as recorded lies under a root or this project as opened.
    host.sessionDirectoryAdmits = sessionDirectoryAdmission(roots, homes, [paths.project]);
    const sources: ConfigSource[] = [];
    const ignoredKeys: string[] = [];
    const invalidEntries: string[] = [];
    host.resolvedConfig = resolveConfig(paths.project, paths.environment, { persist: false, sources,
      homeOnlyPaths: roots.contained, ignoredKeys, invalidEntries });
    if (roots.contained) host.resolvedConfig.federation_root = federationRoot;
    // Design audit SAMS-03: an excluded folder inside an admitted project is a hard exclusion for its file index too.
    host.rootExclusions = root => roots.excludedWithin(root);
    // The debug setting is known now; the pre-migration backup's record below needs it before initializePlugin.
    sink = debugSink(paths.config, host.resolvedConfig.debug || host.resolvedConfig.debug_verbose);
    const projectDb = join(paths.project, '.state', 'sams.db');
    const backupConfig = premigrationBackupConfig(host.resolvedConfig.backup_path);
    // Release item D (round 5): a backup-and-upgrade of this database already running in this process (another
    // activation of the same project) holds the file's exclusive lock; wait for it, then read the upgraded database.
    await Promise.race([upgradeSettled(projectDb), new Promise<void>(resolve => {
      if (activation.abort.signal.aborted) resolve(); else activation.abort.signal.addEventListener('abort', () => resolve(), { once: true });
    })]);
    if (activation.abort.signal.aborted) return activation.cleanup;
    let plan: MigrationPlan | null;
    let destination: AdmittedBackupDestination | null = null;
    let newProjectUuid: string | null = null;
    let admittedSource: SourceLocation | null = null;
    try {
      // Release item D, round 10 (review R9-01): the database admitted here is bound by where its folder resolves and
      // which file it is, read before the admission and again after the plan read: both readings must agree, so the
      // folder admitted and the file whose plan was read are the ones bound. That binding is carried to everything
      // that later writes this project's database (the backup-and-upgrade Worker, initializePlugin's connections and,
      // through them, the periodic backup), and each refuses a different file before its first write.
      const stateFolder = join(paths.project, '.state');
      const beforeDir = canonicalStoragePath(stateFolder);
      // Round 12 (review R11-03): the .state folder itself, bound (its real path and identity, held to its name), or,
      // when it does not exist yet, the project folder it will be made in. The binding, not the name, is what startup
      // later opens and creates through; a folder renamed or replaced at the same name is not the one admitted.
      const folderBefore = BoundDir.tryBind(stateFolder, { pinned: true });
      const before = sourceLocation(projectDb);
      // Release item M: SAMS writes .state/.gitignore beside the database, so the folder itself is admitted first.
      // Here rather than in admitStoredSchemas, whose source the rollback packets pin.
      if (roots.contained) admitStorage(join(paths.project, '.state'));
      admitStoredSchemas(paths.project, host.resolvedConfig, paths.environment, roots.contained ? admitStorage : undefined);
      // Release item D: what this start's migration would do, read once on a short read-only connection after
      // admission and judged against the whole manifest (core/migration-gate.ts). A database with tables but no
      // stamps, or with stamps this build does not define or a skipped slot, is refused here, before any backup or
      // change.
      const stored = readStoredPlan(projectDb, folderBefore instanceof BoundDir ? folderBefore : undefined);
      plan = stored?.plan ?? null;
      const after = sourceLocation(projectDb);
      const afterDir = canonicalStoragePath(stateFolder);
      const folderAfter = BoundDir.tryBind(stateFolder, { pinned: true });
      // The folder resolves to the same place at both readings and is the same folder object, and a database there at
      // both is the same file. One that appears in that folder meanwhile (another window of this project creating it)
      // is bound as found; an upgrade needs the same file at both readings.
      const folderChanged = folderBefore instanceof BoundDir
        && (!(folderAfter instanceof BoundDir) || !folderBefore.same(folderAfter));
      if (afterDir !== beforeDir || folderChanged || (before && after && !sameSourceLocation(before, after))
        || (stored?.plan.kind === 'upgrade' && !(before && after))) {
        throw new SAMSError('SOURCE_MOVED', `SAMS did not start in ${paths.project}: ${projectDb} was moved, replaced or `
          + 're-pointed while SAMS checked it, so which database was checked cannot be told. Nothing was written to it. '
          + 'Restart OpenCode once .state is where it belongs.');
      }
      // The bound folder itself (the canonical place both readings found) is what is admitted.
      if (roots.contained) admitStorage(afterDir);
      admittedSource = after;
      const parentFolder = folderAfter instanceof BoundDir ? null : BoundDir.tryBind(paths.project, { pinned: true });
      host.admittedSource = { resolved: afterDir, source: after,
        folder: folderAfter instanceof BoundDir ? folderAfter.binding : null,
        parent: parentFolder instanceof BoundDir ? parentFolder.binding : null };
      if (stored?.plan.kind === 'upgrade') {
        // Release item D (round 5, review R4-04): the folder the pre-migration backup actually goes to (the project's
        // .state/backups, or its own subfolder under a configured backup_path; junctions followed) passes the same
        // storage admission before anything is created there. The Worker writes, publishes and prunes only while it
        // still resolves to the place admitted here (lifecycle/backup.ts AdmittedBackupDestination).
        // Round 9 (review R8-02): a database with no project UUID is given one by the sequence before its backup; it
        // is chosen here, so the folder admitted is the one named by it.
        if (!positiveProjectUuid(stored.projectUuid)) newProjectUuid = randomUUID();
        const dir = resolveBackupDir(backupConfig, paths.project, positiveProjectUuid(stored.projectUuid) ?? newProjectUuid);
        if (roots.contained) admitStorage(dir);
        destination = admittedBackupDestination(dir);
      }
    } catch (error) {
      if (isSqliteBusy(error)) {
        // Another process is upgrading it, or holds it exclusively: nothing here changed it.
        outage.refuseUnbackedMigration(databaseBusyMessage(projectDb));
        return activation.cleanup;
      }
      if (error instanceof BoundFsError) {
        // Round 13 (review R12-S4): a folder bound here that changed before its checked read (the plan's open) is the
        // same refusal as a database moved while SAMS checked it, not a setup failure.
        outage.refuseUnbackedMigration(`SAMS did not start in ${paths.project}: ${error.message}. Nothing was written to `
          + `${projectDb}. Restart OpenCode once .state is where it belongs.`);
        return activation.cleanup;
      }
      if (!(error instanceof SAMSError)) throw error;
      if (error.code === 'NEWER_SAMS_DATABASE') outage.refuseNewerDatabase();
      else if (error.code === 'OUTSIDE_PROJECT_ROOTS') { outage.disable('disabled:outside_project_roots'); logOff('storageOutside', SAMS_OFF_LOG.storageOutside(paths.project)); }
      else if (error.code === 'UNSAFE_PROJECT_LOCATION') { outage.disable('disabled:unsafe_project_location'); logOff('storageUnsafe', SAMS_OFF_LOG.storageUnsafe(paths.project)); }
      else if (MIGRATION_GATE_REFUSALS.has(error.code)) outage.refuseUnbackedMigration(error.message);
      else throw error;
      // Keep only the warning carrier alive for late/reconnecting TUI clients.
      // No initializer, provider, tools, work handlers or project writes run.
      return activation.cleanup;
    }
    // Release item D (round 5): an existing database below this build's schema is backed up and upgraded in one step,
    // in the backup Worker, on one connection under SQLite's exclusive lock (lifecycle/premigration-upgrade.ts); this
    // thread only waits. An ordinary start, with nothing to migrate, does no further work here. If the backup cannot
    // be made, or the database cannot be locked, nothing is migrated and SAMS stays off in this project with the cause
    // and remedy in a warning, as a database from a newer SAMS does. Shared outage warnings reach this Location only
    // once SAMS will serve it (admit, after the upgrade).
    const migration = plan?.kind === 'upgrade' ? plan.step : null;
    if (migration && admittedSource) {
      const outcome = await backupAndUpgrade({ dbPath: projectDb, source: admittedSource, projectRoot: paths.project, step: migration,
        config: backupConfig, destination, newProjectUuid, owner: activation.owner, signal: activation.abort.signal,
        lifetime: host.backupLifetime });
      if (!outcome.ok) {
        if (activation.abort.signal.aborted) return activation.cleanup;
        if (outcome.kind === 'refused' && outcome.code === 'NEWER_SAMS_DATABASE') {
          // A newer database put at the path after the plan read: the typed newer-database warning.
          outage.refuseNewerDatabase();
          return activation.cleanup;
        }
        let refusal: SAMSError;
        if (outcome.kind === 'moved') {
          refusal = upgradeMovedRefusal(projectDb, outcome.step, outcome.reason);
        } else if (outcome.kind === 'migration_failed') {
          refusal = upgradeFailedRefusal(projectDb, outcome.step ?? migration, outcome.backupPath ?? null, outcome.reason);
        } else if (outcome.kind === 'refused') {
          refusal = upgradeRefusedRefusal(projectDb, migration, outcome.reason);
        } else {
          // Name the file whose "backup_path" this start reads (review R2-10): the home's own when SAMS is limited to
          // project roots (config.ts reads only that one then), the project's otherwise.
          const setting = roots.contained
            ? { file: join(hostXdgDir('config', paths.environment), 'opencode', 'sams.json'), insideRoots: true }
            : { file: join(paths.project, 'sams.json'), insideRoots: false };
          refusal = await premigrationRefusal(projectDb, outcome.step ?? migration,
            premigrationBackupDir(backupConfig, paths.project), outcome.reason, setting);
        }
        sink('premigration-backup-failed', { message: refusal.message, kind: outcome.kind, ...migration });
        outage.refuseUnbackedMigration(refusal.message);
        return activation.cleanup;
      }
      if (outcome.upgraded && 'withdrawn' in outcome) {
        // Round 6 (review R5-01): upgraded, but its backup changed during the upgrade; it is not offered as a rollback.
        sink('premigration-backup-withdrawn', { reason: outcome.withdrawn, ...outcome.step, applied: outcome.applied,
          version: outcome.version });
        // Without debug too: the one service-log line per key this module writes (as for SAMS being off).
        logSamsOffOnce(logFile, `backup-withdrawn\0${paths.project}`, `SAMS upgraded ${projectDb} from schema `
          + `${outcome.step.fromVersion} to ${outcome.version}, but its pre-migration backup changed during the upgrade and `
          + `is not offered for restore (${outcome.withdrawn}); an earlier approved backup, if any, is listed by `
          + 'scripts/restore-backup.ts --list');
      } else if (outcome.upgraded) {
        sink('premigration-backup', { path: outcome.path, sizeBytes: outcome.sizeBytes, sha256: outcome.sha256,
          ...outcome.step, applied: outcome.applied, version: outcome.version });
      }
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
    // invalid_entries is declared here rather than in types.ts, which the search reader's identity covers.
    const configuration: StatusHostView['configuration'] & { invalid_entries?: string[] } = { mode: 'read-only', sources,
      ...(ignoredKeys.length ? { ignored_keys: ignoredKeys.sort(),
        ignored: `Ignored in this OpenCode home: ${ignoredKeys.join(', ')} (set only by the home's SAMS configuration).` } : {}),
      ...(invalidEntries.length ? { invalid_entries: invalidEntries } : {}),
      observation: 'SAMS reads sams.json at project activation without writing it. Settings come from permitted layers and defaults. `invalid_entries` lists rejected `model_key_aliases` values or pairs and why; it is not a general configuration validation report.' };
    const statusHostView: StatusHostView = {
      searchReader: host.searchReader?.status,
      sessionPipeline: { host: 'v2', indexing: 'active', observation: 'Native v2 text-only background indexing; search admits reconciled homes only.' },
      sessionIndexing: { active: true, existing_indexes: 'writable', observation: 'Imported coordinates reconcile once per project; no remote writes from search.' },
      sessionReconciliation: db=>indexStatus(db)??{state:'not yet reconciled on v2'},
      configuration,
    };
    // Release item D (round 5): initializePlugin classifies the file on the connection it writes through, before any
    // write-affecting pragma (core/migration-gate.ts), on every start. A database put at the path after the plan read
    // or the upgrade (an older one, which only the backup-and-upgrade step upgrades; a newer or foreign one; one
    // without stamps) is refused there unchanged, with its cause, as a failed backup is.
    let state: ReturnType<typeof initializePlugin>;
    try {
      state = initializePlugin({ projectPath: paths.project, environment: paths.environment,
        embeddingProvider, host,
        onLocalBrokerNotice: kind => outage.local(FROZEN_TOAST_PAYLOADS[kind === 'unavailable'
          ? 'entered:broker_may_recover' : 'cleared:broker_may_recover']),
        acquireConfiguredRoster: () => acquireConfiguredRoster(context, 2000, activation.abort.signal) });
    } catch (error) {
      if (isSqliteBusy(error)) {
        sink('migration-refused', { message: String(error), code: 'SQLITE_BUSY' });
        outage.refuseUnbackedMigration(databaseBusyMessage(projectDb));
        return activation.cleanup;
      }
      if (!(error instanceof SAMSError) || !MIGRATION_GATE_REFUSALS.has(error.code)) throw error;
      sink('migration-refused', { message: error.message, code: error.code });
      if (error.code === 'NEWER_SAMS_DATABASE') outage.refuseNewerDatabase();
      else outage.refuseUnbackedMigration(error.message);
      return activation.cleanup;
    }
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
