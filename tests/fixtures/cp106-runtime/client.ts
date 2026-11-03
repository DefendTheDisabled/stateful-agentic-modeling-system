import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPrivateEnvironment, output, receipt, runRoot, until, within, type RuntimeJob } from './owned.js';

/** The real client -> real election -> real custodied runSupervisor -> real worker.
 * The only composition difference is the thin identity-registration entrypoint.
 * Diagnostic patience/startWait are extended solely to avoid censored cold samples.
 * Bulk jobs use normal idle policy; intentional-retirement arms may override it. */
export async function makeClient(job: RuntimeJob, diagnosticCold = false, idleShutdownMs?: number) {
  assertPrivateEnvironment(job); assert.equal(process.platform, 'win32');
  const load = (file: string): Promise<any> => import(pathToFileURL(join(job.sourceRoot, file)).href);
  const [{ BrokerClient }, { createBrokerProviders }, { AvailabilitySeam, CORE_REALM_HOOKS }, { productionConnect },
    { reconstructExpectedProfile }, constants] = await Promise.all([
    load('src/embedding/broker/client.ts'), load('src/embedding/broker/provider.ts'),
    load('src/embedding/broker/availability.ts'), load('src/embedding/broker/production.ts'),
    load('tests/fixtures/embedding-broker/client-process.ts'), load('src/embedding/broker/constants.ts'),
  ]);
  // Exercise a REAL isolated global setting, not a manufactured `source:global`.
  const configDir = within(job.root, join(process.env.XDG_CONFIG_HOME!, 'opencode'));
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'sams.json'), JSON.stringify({ embedding_broker_enabled: true,
    ...(job.mode === 'cpu_only' ? { embedding_broker_execution_provider: 'cpu' } : {}) }));
  const project = within(job.root, join(runRoot(job), 'project')); mkdirSync(project, { recursive: true });
  const { resolveConfig } = await load('src/plugin/config.ts');
  const config = resolveConfig(project);
  // Whole-base has no embedding_mode field; its explicit global CPU request is
  // still read by its own existing resolver, never inferred from the platform.
  const mode = config.embedding_mode ?? (config.embedding_broker_execution_provider === 'cpu' ? 'cpu_only' : 'gpu');
  assert.equal(mode, job.mode);
  const binding = mode === 'cpu_only' ? { executionProvider: 'cpu', dtype: 'q8' }
    : { executionProvider: 'webgpu', dtype: 'fp16' };
  const models = within(job.root, join(job.root, 'models'));
  const expectedProfile = reconstructExpectedProfile(job.sourceRoot, models, binding);
  const runtimeDirectory = within(job.root, join(process.env.XDG_STATE_HOME!, 'sams', 'broker'));
  mkdirSync(dirname(runtimeDirectory), { recursive: true });
  writeFileSync(join(dirname(runtimeDirectory), 'cp106-run.json'), JSON.stringify({ root: job.root, owner: job.owner,
    hold: job.hold, runRoot: runRoot(job), custodyDeadlineMs: job.custodyDeadlineMs }));
  const availability: unknown[] = [], seam = new AvailabilitySeam(); seam.subscribe((event: unknown) => availability.push(event));
  const client = new BrokerClient({ runtimeDirectory, expectedProfile, embeddingMode: mode,
    embeddingModeSource: config.embedding_mode_source ?? 'legacy_global_request',
    ...(diagnosticCold ? { foregroundEstablishmentPatienceMs: 120_000 } : {}),
    handshakeTimeoutMs: constants.HANDSHAKE_DEADLINE_MS }, {
    connect: productionConnect, nowMs: Date.now, availability: seam, pid: process.pid,
    autoStart: { supervisorEntry: join(job.sourceRoot, 'tests/fixtures/cp106-runtime/supervisor-entry.ts'),
      workerEntry: job.workerEntry ?? join(job.sourceRoot, 'src/embedding/broker/worker.ts'), cacheRoot: models,
      buildIdentity: 'cp106-owned-native-runtime', executionProvider: binding.executionProvider,
      idleShutdownMs: idleShutdownMs ?? constants.SUPERVISOR_IDLE_SHUTDOWN_MS,
      lockWaitMs: constants.SUPERVISOR_TEARDOWN_LOCK_WAIT_MS,
      startWaitMs: diagnosticCold ? 120_000 : constants.STARTING_SUPERVISOR_WAIT_MS,
      failureBound: { threshold: constants.CROSS_GENERATION_FAILURE_THRESHOLD,
        windowMs: constants.CROSS_GENERATION_FAILURE_WINDOW_MS, cooldownMs: constants.CROSS_GENERATION_FAILURE_COOLDOWN_MS } },
  });
  const providers = createBrokerProviders(client, seam, CORE_REALM_HOOKS);
  const adapter = await load('src/embedding/broker/adapter-win32.ts');
  const { createCustodyTreeOps } = await load('src/embedding/broker/monitor.ts');
  const backend = adapter.createWindowsCustodyBackend(), tree = createCustodyTreeOps(backend);
  receipt(job, { kind: 'client', pid: process.pid, argv: process.argv.slice(1), runtimeDirectory, mode });
  return { client, providers, expectedProfile, runtimeDirectory, backend, tree, availability, load,
    observedRuntimeFacts: () => (client as any).connection?.health?.runtimeFacts ?? null,
    async close() {
      await client.close();
      try {
        // This is the explicitly private, exclusively owned fixture tree, not
        // a shared live broker. Terminate through custody, never an inferred
        // PID/port, rather than waiting five minutes for normal idle retirement.
        if (await tree.treeLiveness(runtimeDirectory) === 'alive') {
          const termination = await tree.terminateTree(runtimeDirectory);
          assert(termination.terminated && termination.deathVerified, 'owned fixture death must be verified');
        }
        await until(async () => await tree.treeLiveness(runtimeDirectory) === 'dead', 30_000);
      }
      catch (error) {
        output(job, 'teardown-incomplete.json', { runtimeDirectory, liveness: await tree.treeLiveness(runtimeDirectory),
          policy: 'no unverified or port-based kill; retain owned records for exact identity teardown' });
        throw error;
      }
      output(job, 'teardown.json', { treeLiveness: 'dead', runtimeDirectory, verified: true });
    } };
}
