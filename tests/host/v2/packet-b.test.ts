import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setup } from '../../../src/host/v2/server.js';
import { configuredModelAbsence } from '../../../src/host/v2/model-availability.js';
import * as production from '../../../src/embedding/broker/production.js';
import { admitDatabase, admitStoredSchemas } from '../../../src/host/v2/admission.js';
import { admitRemoteDatabase, setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { CONFIG_DEFAULTS, resolveConfig, type ConfigSource } from '../../../src/plugin/config.js';
import { initializePlugin, shutdownPlugin } from '../../../src/plugin/index.js';
import { getMigrationManifest, initializeProjectDatabase } from '../../../src/core/migrations.js';
import { enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { backfillStateEntryEmbeddings } from '../../../src/lifecycle/state-entry-backfill.js';
import { backfillFileEmbeddings, processFile } from '../../../src/files/indexer.js';
import { FileScope } from '../../../src/files/scope.js';
import { closeCachedTargetDbs, openFederation, openTargetDb } from '../../../src/core/federation.js';
import { logMode3Retrievals } from '../../../src/plugin/tools.js';
import { rateRetrieval } from '../../../src/read/feedback.js';
import { parseStateUpdateAgents, SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { loadSetupInstructions } from '../../../src/prompts/loader.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { rootOf, samsControl, skipWithout } from '../../fixtures/external-material.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { requireModelsAbsent } from '../../fixtures/model-premise.js';
import { MODEL_CACHE_AVAILABLE } from '../../fixtures/embedding-broker/worker-fixture.js';
import { fixture as stateFixture, federationFixture, seed, body, meta, UUID, OTHER } from '../../fixtures/cp084.js';

const cleanups: Array<() => unknown | Promise<unknown>> = [];
const newerRefusal = 'This SAMS database was migrated by a newer SAMS version; this SAMS will not open or write it.';
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeCachedTargetDbs(); setRemoteDatabaseAdmission(); resetEmbeddingHealthForTests();
});
function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (existsSync(root)) for (const name of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, name.name);
    if (name.isDirectory()) for (const [key, value] of Object.entries(tree(path))) result[`${name.name}/${key}`] = value;
    else result[name.name] = readFileSync(path).toString('hex');
  }
  return result;
}
const call: any = { id: 'packet-b-call', sessionID: 'packet-b-session', messageID: 'packet-b-message',
  agent: 'state-manager', signal: new AbortController().signal, progress: async () => {} };
async function status(host: ReturnType<typeof fakeHost>) {
  const output: any = await host.tools.get('sams_status')!.execute({}, call);
  return JSON.parse(output.content[0].text).projects[0];
}

// With a supplied public model copy (SAMS_TEST_PUBLIC_MODELS_ROOT), other files stage its CPU files into this run's
// shared model cache, and that cache is a protected root a test may not redirect (CP-061 T-30). This test needs all
// four GPU-closure files missing, so it runs only without a copy: every public clone, and any run without one.
if (MODEL_CACHE_AVAILABLE) console.warn('[SAMS] tests/host/v2/packet-b.test.ts: packet b absent models skipped: a public model '
  + 'copy is supplied (SAMS_TEST_PUBLIC_MODELS_ROOT), and other tests stage it into the shared model cache this test needs empty');
test.skipIf(MODEL_CACHE_AVAILABLE)('packet b absent models: setup status, startup backfill and file drains stay quiet and pending', async () => {
  resetEmbeddingHealthForTests();
  const f = fixture('packet-b-absence'), h = fakeHost(f.directory), before = tree(f.config);
  writeFileSync(join(f.directory, 'sams.json'), JSON.stringify({ federation_root: false, file_include_patterns: CONFIG_DEFAULTS.file_include_patterns }));
  // Release item C: an order-dependent failure in full runs; fail here with what the process sees.
  requireModelsAbsent(resolveConfig(f.directory, f.environment, { persist: false }), 'packet b absent models',
    ['config.json', 'model_fp16.onnx', 'tokenizer.json', 'tokenizer_config.json']);
  let state!: ReturnType<typeof initializePlugin>;
  const cleanup = await setup(h, { environment: f.environment, observe(_activation, value) { state = value; } });
  cleanups.push(cleanup);
  const report = await status(h);
  expect(report.embedding_service).toMatchObject({ available: false, detail: 'model_artifacts_missing', dimensions: 768 });
  expect(report.embedding_service.model_id).toBe(state.embeddingProvider!.modelId);
  expect(report.embedding_service.missing_artifacts).toEqual(['config.json', 'model_fp16.onnx', 'tokenizer.json', 'tokenizer_config.json']);
  // P7 indexing capability is active even without models; source readiness is separate.
  expect(report.session_pipeline).toMatchObject({ host: 'v2', indexing: 'active' });
  expect(report.session_pipeline).not.toHaveProperty('status');
  expect(JSON.stringify(report.session_pipeline)).not.toContain('v1-live');
  expect(report.session_index.indexing).toMatchObject({ active: true, existing_indexes: 'writable' });
  expect(report.session_index.v2_reconciliation.state).not.toBe('reconciled');
  expect(report.anomalies.join('\n')).not.toMatch(/Session-index last run unknown|Local embedding service unavailable/);
  expect(report.configuration.mode).toBe('read-only');
  expect(report.configuration.sources.every((s: any) => s.state === 'read' || !('missing_keys' in s))).toBe(true);
  const id = seed(state.db!, 1, { embedding_status: 'pending' });
  // The actual activation timer sees this pending row; the explicit drain covers the same provider too.
  await Bun.sleep(350);
  expect(await backfillStateEntryEmbeddings(state.db!, state.embeddingProvider!)).toBe(0);
  expect(body(state.db!, id).embedding_status).toBe('pending');
  writeFileSync(join(f.directory, 'note.md'), '# Packet b\n\nPACKET_B_KEYWORD');
  expect(processFile(state.db!, f.directory, 'note.md', state.resolvedConfig.file_category_suffixes,
    state.resolvedConfig.file_authority_patterns, state.resolvedConfig.file_index_code_extensions, state.embeddingProvider,
    { scope: new FileScope(state.resolvedConfig) }).outcome).toBe('indexed');
  expect(await backfillFileEmbeddings(state.db!, state.embeddingProvider!)).toBe(0);
  expect(state.db!.query<any, []>('SELECT embedding_status FROM project_files').all().every(r => r.embedding_status === 'pending')).toBe(true);
  const search: any = await h.tools.get('file_search')!.execute({ query: 'PACKET_B_KEYWORD' }, call);
  const result = JSON.parse(search.content[0].text);
  expect(result.results).toHaveLength(1);
  expect(result.semantic_unavailable).toEqual({ reason: 'broker_composition_refused', scope: 'local_project' });
  expect(getEmbeddingAvailability().available).toBe(true);
  expect(h.rpcEvents).toEqual([]);
  expect(tree(f.config)).toEqual(before);
  // Real realm faults still take precedence and route the unchanged P6 selector.
  enterUnavailable('broker_unavailable', 1, 1);
  const fault = await status(h);
  expect(fault.embedding_service.reason).toBe('broker_unavailable');
  expect(fault.anomalies.join('\n')).toContain('Local embedding service unavailable');
  expect(h.rpcEvents.at(-1)!.selector).toBe('entered:broker_may_recover');
});

test('packet b probe distinguishes missing files from directories, errors, complete artifacts and explicit rollback', () => {
  const f = fixture('packet-b-probe'), base = join(f.root, 'model'), files = ['onnx/model.onnx', 'tokenizer.json'];
  mkdirSync(base);
  const probe = spyOn(production, 'expectedModelArtifacts').mockReturnValue({ base, files });
  try {
    expect(configuredModelAbsence(CONFIG_DEFAULTS).provider?.localUnavailable).toMatchObject({ detail: 'model_artifacts_missing',
      missing_artifacts: ['model.onnx', 'tokenizer.json'] });
    mkdirSync(join(base, 'onnx/model.onnx'), { recursive: true });
    expect(configuredModelAbsence(CONFIG_DEFAULTS)).toEqual({ modelWork: true });
    probe.mockReturnValue({ base, files: ['tokenizer.json'] });
    writeFileSync(join(base, 'tokenizer.json'), '{}');
    expect(configuredModelAbsence(CONFIG_DEFAULTS)).toEqual({ modelWork: true });
    probe.mockReturnValue({ base, files: ['tokenizer.json/child'] });
    expect(configuredModelAbsence(CONFIG_DEFAULTS)).toEqual({ modelWork: true });
    expect(configuredModelAbsence({ ...CONFIG_DEFAULTS, embedding_broker_enabled: false }).provider?.startRefusal?.cause).toBe('in_process_embedding_unsupported');
    probe.mockReturnValue({ base, files: ['tokenizer.json', 'onnx/partial.onnx'] });
    const absent = configuredModelAbsence(CONFIG_DEFAULTS).provider?.localUnavailable;
    expect(absent && 'missing_artifacts' in absent ? absent.missing_artifacts : undefined).toEqual(['partial.onnx']);
  } finally { probe.mockRestore(); }
  const a = production.expectedModelArtifacts('webgpu')!, b = production.expectedModelArtifacts('webgpu')!;
  expect(a.files).toContain('tokenizer.json'); expect(a.files).toContain('tokenizer_config.json');
  a.files.length = 0; expect(b.files.length).toBeGreaterThan(2);
});

test('packet b preserves explicit null provider and does not probe on v1', async () => {
  const probe = spyOn(production, 'expectedModelArtifacts');
  try {
    const f = fixture('packet-b-null');
    cleanups.push(await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null,
      observe(_a, state) { expect(state.embeddingProvider).toBeNull(); } }));
    expect(probe).not.toHaveBeenCalled();
    const v1 = fixture('packet-b-v1');
    const state = initializePlugin({ projectPath: v1.directory, environment: v1.environment });
    cleanups.push(() => shutdownPlugin(state));
    expect(probe).not.toHaveBeenCalled();
  } finally { probe.mockRestore(); }
});

test('packet b default policy installs no schema admission; the initializer and routed opener still refuse a future stamp on their own handle', async () => {
  // Release item D, round 5 (review R4-02): before, with no admission installed, both opened and wrote a database
  // carrying a stamp this build does not define. Now the migration gate classifies the file on the handle that would
  // write it (core/migration-gate.ts), whatever the host installed; the default remote-admission policy stays a no-op.
  setRemoteDatabaseAdmission();
  const f = fixture('packet-b-v1-no-guard');
  const first = initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null });
  const path = first.dbPath;
  await shutdownPlugin(first);
  const writer = new Database(path);
  writer.run('INSERT INTO schema_migrations(version,name) VALUES (999, ?)', ['fixture-future-stamp']); writer.close();
  expect(() => admitRemoteDatabase(path)).not.toThrow(); // no admission installed
  const main = readFileSync(path);
  expect(() => initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null }))
    .toThrow(newerRefusal);
  expect(() => openTargetDb(path)).toThrow(newerRefusal);
  expect(readFileSync(path)).toEqual(main);
});

test('packet b config virtual fill matches successful v1 create/backfill across layers without writes', () => {
  for (const global of [undefined, '{', '[]', '{"backup_enabled":false}', '{"backup_enabled":null}']) {
    for (const custom of [undefined, '{', '[]', '{"debug":false}']) for (const layout of ['none', 'separate', 'same']) {
      const configs: unknown[] = [];
      for (const persist of [true, false]) {
        const f = fixture('packet-b-config'), xdg = join(f.root, 'xdg');
        const env: NodeJS.ProcessEnv = { ...f.environment, XDG_CONFIG_HOME: xdg };
        if (layout === 'none') delete env.OPENCODE_CONFIG_DIR;
        else env.OPENCODE_CONFIG_DIR = layout === 'same' ? join(xdg, 'opencode') : f.config;
        mkdirSync(join(xdg, 'opencode'), { recursive: true });
        if (global !== undefined) writeFileSync(join(xdg, 'opencode/sams.json'), global);
        if (layout !== 'none' && custom !== undefined) writeFileSync(join(env.OPENCODE_CONFIG_DIR!, 'sams.json'), custom);
        const before = tree(f.root), sources: ConfigSource[] = [];
        const config = resolveConfig(f.directory, env, { persist, sources });
        configs.push({ ...config, embedding_mode_config_file: config.embedding_mode_config_file?.replace(f.root, '<fixture>') });
        if (!persist) expect(tree(f.root)).toEqual(before);
        for (const source of sources) {
          if (source.state !== 'read') expect(source).not.toHaveProperty('missing_keys');
          else expect(source.missing_keys).toBeInstanceOf(Array);
        }
        if (persist && layout !== 'none' && custom === undefined && layout !== 'same')
          expect(existsSync(join(env.OPENCODE_CONFIG_DIR!, 'sams.json'))).toBe(true);
      }
      expect(configs[1]).toEqual(configs[0]);
    }
  }
  const f = fixture('packet-b-v1-backfill'), path = join(f.config, 'sams.json');
  writeFileSync(path, '{"backup_enabled":false}');
  resolveConfig(f.directory, f.environment);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ backup_enabled: false, hook_enabled: true });
});

test('packet b native fresh home shows setup until a director is configured, without writing sams.json', async () => {
  for (const configured of [false, true]) {
    const root = createIsolatedTestDir('fresh-native-setup');
    const directory = join(root, 'project'), config = join(root, 'xdg', 'opencode');
    const configFile = join(config, 'sams.json'), projectFile = join(directory, 'sams.json');
    mkdirSync(directory, { recursive: true }); mkdirSync(config, { recursive: true });
    const supplied = '{"state_update_agents":"primary"}';
    if (configured) writeFileSync(configFile, supplied);
    const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root,
      XDG_CONFIG_HOME: join(root, 'xdg'), OPENCODE_CONFIG_DIR: config };
    const host = fakeHost(directory);
    host.options = { projectRoots: [root], federationRoot: false };
    const cleanup = await setup(host, { environment, embeddingProvider: null });
    try {
      expect(host.registeredAgents.has('state-manager')).toBe(true);
      expect(host.registeredSkills.has('state-migration')).toBe(true);
      const sessionID = 'ses_fresh_setup';
      host.sessions.set(sessionID, { id: sessionID });
      const event = { sessionID, agent: 'plan', system: [] as Array<{ type: 'text'; text: string }>, messages: [], tools: {} };
      await host.request('context', event);
      const text = event.system.map(part => part.text).join('\n');
      expect(text.includes(loadSetupInstructions().trim())).toBe(!configured);
      expect(text).not.toContain('<!-- Edited by:');
      expect(text).toContain('Adoption has not started.');
      expect(text).toContain('Normal SAMS state instructions and payloads are withheld');
      expect(existsSync(projectFile)).toBe(false);
      expect(existsSync(configFile)).toBe(configured);
      if (configured) expect(readFileSync(configFile, 'utf8')).toBe(supplied);
    } finally { await cleanup(); }
  }
});

test('packet b reference plus virtual defaults carries v1 production agent lists, not its live federation', () => {
  const reference = JSON.parse(readFileSync(new URL('../../../packet/v2/sams.json', import.meta.url), 'utf8'));
  // This is an intentional reference, not a complete serialization of the current resolver.
  // Pin omissions explicitly: a newly missing reference key must not silently pass as another subset.
  const omitted = new Set(['state_manager_definition', 'maintenance_notice',
    'file_scope_exclude_patterns', 'file_scope_allow_patterns',
    'file_search_observation_active_days', 'file_search_observation_min_rows',
    'embedding_gpu_space', 'embedding_retired_spaces',
    // CP-stm-126: the home's declared model replacements (default {}); the v2 lead writes the seed value into the home's
    // reference sams.json at batch time (evidence/cp126/impl/model-predecessors.seed.json), not into this sealed packet.
    'model_predecessors',
    // Release item L: the source-size limit (default 4 MiB) and the registry opt-in (default false) take their defaults;
    // DTD's home sets dev_registry through its own sams.json delta, not this sealed packet.
    'file_index_max_bytes', 'dev_registry']);
  expect(Object.keys(reference).sort()).toEqual(Object.keys(CONFIG_DEFAULTS).filter(key => !omitted.has(key)).sort());
  expect(reference.state_update_agents).toEqual(['primary', 'partner-opus', 'partner-gpt']);
  expect(reference.sams_excluded_agents).toEqual([]);
  expect(parseStateUpdateAgents(JSON.stringify(reference.state_update_agents)).kind).not.toBe('unconfigured');
  expect(reference.federation_root).toBe(false);
  // Release item L (K-06): this sealed DTD reference still spells out the DTD conventions that left the public defaults
  // (they now live in DTD's home sams.json). Exactly those differ; every other value is the default.
  const acfStateFiles = ['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md', 'state-archive-index.md'];
  const dtdAuthority = ['_dev-registry/**', 'sams-roadmap/**'];
  expect(reference.file_exclude_patterns.filter((p: string) => acfStateFiles.includes(p))).toEqual(acfStateFiles);
  expect(reference.file_authority_patterns.user_authored.filter((p: string) => dtdAuthority.includes(p))).toEqual(dtdAuthority);
  const withoutDtd = { ...reference,
    file_exclude_patterns: reference.file_exclude_patterns.filter((p: string) => !acfStateFiles.includes(p)),
    file_authority_patterns: { ...reference.file_authority_patterns,
      user_authored: reference.file_authority_patterns.user_authored.filter((p: string) => !dtdAuthority.includes(p)) } };
  expect({ ...CONFIG_DEFAULTS, ...withoutDtd, federation_root: undefined, state_update_agents: CONFIG_DEFAULTS.state_update_agents }).toEqual(CONFIG_DEFAULTS);
});

test('packet b adopted native project with production agent list has no setup prompt', async () => {
  const f = fixture('packet-b-adopted');
  writeFileSync(join(f.config, 'sams.json'), readFileSync(new URL('../../../packet/v2/sams.json', import.meta.url)));
  cleanups.push(await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null,
    observe(_a, state) {
      meta(state.db!, 'migration_status', 'adopted');
      const configured = new SystemInstructionHandler(state.db!, state.resolvedConfig);
      const unconfigured = new SystemInstructionHandler(state.db!, { ...state.resolvedConfig, state_update_agents: ['state-manager'] });
      for (const [agent, subagent] of [['principal-opus', false], ['partner-opus', true], ['partner-gpt', true],
        ['associate-gpt', true], ['state-manager', true]] as const) {
        expect(configured.getInstructions(agent, subagent)).not.toContain('## SAMS Setup Required');
        expect(configured.getInstructions(agent, subagent)).not.toContain('## SAMS Lifecycle Setup / Onboarding');
        if (agent !== 'state-manager') expect(unconfigured.getInstructions(agent, subagent)).toContain('## SAMS Setup Required');
      }
    } }));
});

function stamped(path: string, rows: readonly { version: number; name: string }[], wal = false) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  if (wal) db.exec('PRAGMA journal_mode=WAL');
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT DEFAULT (datetime('now')))");
  for (const row of rows) db.run('INSERT INTO schema_migrations(version,name) VALUES (?,?)', [row.version, row.name]);
  return db;
}
test('packet b schema admission accepts known/subset/unstamped and refuses newer, foreign-slot and federation stamps', () => {
  const f = fixture('packet-b-stamps'), known = getMigrationManifest();
  expect(known.map(row => row.version)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1)); // CP-stm-126: 22; CP-stm-128: 23
  for (const rows of [known, known.slice(0, 2), []]) {
    const path = join(f.root, crypto.randomUUID() + '.db'), db = stamped(path, rows); db.close();
    expect(() => admitDatabase(path)).not.toThrow();
  }
  for (const [rows, federation] of [[[{ version: 24, name: 'future' }], false], [[{ version: 999, name: 'future' }], false],
    [[{ version: known[0].version, name: 'foreign' }], false], [known.slice(0, 1), true]] as const) {
    const path = join(f.root, crypto.randomUUID() + '.db'), db = stamped(path, rows); db.close();
    const before = tree(dirname(path));
    expect(() => admitDatabase(path, federation)).toThrow(newerRefusal);
    expect(tree(dirname(path))).toEqual(before);
  }
  const path = join(f.root, 'unstamped.db'), db = new Database(path, { create: true }); db.close();
  expect(() => admitDatabase(path)).not.toThrow();
  writeFileSync(join(f.root, 'unreadable.db'), 'not a database');
  expect(() => admitDatabase(join(f.root, 'unreadable.db'))).toThrow();
});

test('packet b setup refuses project/federation before any writable open, state mkdir or gitignore write', async () => {
  for (const target of ['project', 'federation']) {
    const f = fixture('packet-b-refusal'), root = join(f.root, 'workspace');
    const path = target === 'project' ? join(f.directory, '.state/sams.db') : join(root, '.sams/federation.db');
    const db = stamped(path, [{ version: 999, name: 'newer' }]); db.close();
    const before = tree(f.root);
    const host = fakeHost(f.directory);
    // Release item M (K-03): every admitted home is contained, so federation is the home's federationRoot option.
    if (target === 'federation') host.options = { projectRoots: [f.directory], federationRoot: root };
    const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null,
      observe() { throw new Error('Refused setup reached the initializer'); } });
    cleanups.push(cleanup);
    expect(host.tools.size).toBe(0);
    expect(host.registeredAgents.size).toBe(0); expect(host.registeredSkills.size).toBe(0);
    expect(host.rpcEvents).toHaveLength(1);
    expect(host.rpcEvents[0]).toMatchObject({ scope: 'local', selector: 'disabled:newer_database' });
    const current = await host.rpcRoutes.get('sams')!.currentAvailability({});
    expect(current.outages).toContainEqual(host.rpcEvents[0]);
    expect(tree(f.root)).toEqual(before);
    expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
  }
});

test('packet b federation shape admits 3.x and refuses unknown columns, indexes, triggers and views without writes', () => {
  for (const mutation of ['', 'ALTER TABLE projects ADD COLUMN future_column TEXT',
    'DROP INDEX idx_projects_active_path; CREATE INDEX idx_projects_active_path ON projects(path)', 'CREATE INDEX foreign_index ON registry_entries(title)',
    'CREATE TRIGGER foreign_trigger AFTER INSERT ON projects BEGIN SELECT 1; END',
    'CREATE VIEW foreign_view AS SELECT id FROM projects']) {
    const f = fixture('packet-b-federation-shape'), db = openFederation(f.root);
    if (mutation) db.exec(mutation);
    db.close(); const path = join(f.root, '.sams/federation.db'), before = readFileSync(path);
    if (mutation) expect(() => admitDatabase(path, true)).toThrow(newerRefusal);
    else expect(() => admitDatabase(path, true)).not.toThrow();
    // SQLite may create empty WAL/SHM coordination files for a closed WAL-mode
    // database even on a read-only connection. The database bytes must not change.
    expect(readFileSync(path)).toEqual(before);
  }
});

// The genuine N+2.1 federation is made by the clean 47085def field build (SAMS_TEST_SAMS_CONTROL).
const CONTROL = samsControl();
test.skipIf(skipWithout(CONTROL, import.meta.path, 'the N+2.1 field-build federation test'))('N2 federation guard admits genuine N+2.1 federation from the owned control, byte-identical at admission', async () => {
  const buildN = rootOf(CONTROL).replaceAll('\\', '/');
  const head = Bun.spawnSync(['git', '-C', buildN, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'pipe' });
  expect(head.exitCode).toBe(0); expect(head.stdout.toString().trim()).toBe('47085defa304d9b8f5637343e95e0b2be3f41728');
  expect(Bun.spawnSync(['git', '-C', buildN, 'diff', '--quiet', 'HEAD', '--'], { stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
  const source = pathToFileURL(join(buildN, 'src/core/federation.ts')).href;
  const newer = await import(source);
  const f = fixture('packet-b-build-n-federation'), db: Database = newer.openFederation(f.root);
  newer.registerProject(db, 'fixture-project', f.directory, 'fixture-project');
  expect(db.query<any, []>("SELECT name FROM pragma_table_xinfo('projects') WHERE name='missing_since'").get()).toBeTruthy();
  expect(db.query<any, []>('SELECT COUNT(*) AS n FROM schema_migrations').get().n).toBe(0);
  db.close();
  const path = join(f.root, '.sams/federation.db'), before = readFileSync(path);
  expect(() => admitDatabase(path, true)).not.toThrow();
  expect(readFileSync(path)).toEqual(before);
  const host = fakeHost(f.directory);
  // Release item M (K-03): federation is the contained home's federationRoot option; the ignore rule lives in .state.
  host.options = { projectRoots: [f.directory], federationRoot: f.root };
  cleanups.push(await setup(host, { environment: f.environment, embeddingProvider: null }));
  expect(host.tools.has('sams_finding')).toBe(true);
  expect(host.rpcEvents.map(event => event.selector)).not.toContain('disabled:newer_database');
  expect(existsSync(join(f.directory, '.state'))).toBe(true);
  expect(existsSync(join(f.directory, '.state/.gitignore'))).toBe(true);
  expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
});

test('packet b admission sees uncheckpointed WAL stamps and preserves existing DB/WAL bytes', () => {
  const f = fixture('packet-b-wal'), path = join(f.root, 'wal.db'), db = stamped(path, [], true);
  try {
    db.run('INSERT INTO schema_migrations(version,name) VALUES (999, ?)', ['newer-in-wal']);
    const main = readFileSync(path), wal = readFileSync(path + '-wal');
    expect(() => admitDatabase(path)).toThrow(newerRefusal);
    expect(readFileSync(path)).toEqual(main); expect(readFileSync(path + '-wal')).toEqual(wal);
  } finally { db.close(); }
});

test('packet b routed write hook checks cache hits and remains installed after activation disposal', async () => {
  const f = fixture('packet-b-route'), cleanup = await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
  await cleanup();
  // A real target at this build's schema (release item D, round 5: the routed opener no longer creates a schema in a
  // file that has none; it writes only to an existing database already at this build's schema).
  const path = join(f.root, 'target.db'), db = new Database(path, { create: true });
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true); db.close();
  const cached = openTargetDb(path); expect(cached).toBeDefined();
  cached.run('INSERT INTO schema_migrations(version,name) VALUES (999, ?)', ['newer']);
  const main = readFileSync(path), wal = readFileSync(path + '-wal');
  expect(() => openTargetDb(path)).toThrow(newerRefusal);
  expect(readFileSync(path)).toEqual(main); expect(readFileSync(path + '-wal')).toEqual(wal);
  setRemoteDatabaseAdmission();
  expect(() => admitRemoteDatabase(path)).not.toThrow(); // v1/default policy remains no-op.
});

test('packet b routed rating and Mode3 batch refuse newer targets while local logging proceeds', () => {
  const { db } = stateFixture(), fed = federationFixture(), remote = fed.project('remote', OTHER);
  cleanups.push(() => db.close(), () => { remote.db.close(); fed.close(); });
  const localId = seed(db, 1), remoteId = seed(remote.db, 2, { entry_id: `${OTHER}:2` });
  remote.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT)');
  remote.db.run('INSERT INTO schema_migrations(version,name) VALUES (999, ?)', ['newer']);
  setRemoteDatabaseAdmission(admitDatabase);
  const main = readFileSync(remote.dbPath), before = body(remote.db, remoteId).access_count;
  expect(() => rateRetrieval(db, { entry_id: remoteId, useful_score: 0.8, retrieval_mode: 'direct_get' }, null, fed.fed))
    .toThrow(newerRefusal);
  let remoteOpened = false;
  logMode3Retrievals(db, [{ entry_id: localId, content: 'local' }, { entry_id: remoteId, content: 'remote' }],
    'cp084-session', fed.fed, { afterRemoteWritableOpen() { remoteOpened = true; } });
  expect(remoteOpened).toBe(false); expect(body(remote.db, remoteId).access_count).toBe(before);
  expect(db.query("SELECT count(*) AS n FROM injection_log WHERE session_id='cp084-session'").get()).toEqual({ n: 1 });
  expect(readFileSync(remote.dbPath)).toEqual(main);
  remote.db.run('DELETE FROM schema_migrations');
  expect(() => rateRetrieval(db, { entry_id: remoteId, useful_score: 0.8, retrieval_mode: 'direct_get' }, null, fed.fed)).not.toThrow();
});

test('packet b status retains malformed history, real failures and budget skips on inactive native indexing', async () => {
  const f = fixture('packet-b-history'), h = fakeHost(f.directory);
  let db!: Database;
  cleanups.push(await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, state) { db = state.db!; } }));
  meta(db, 'last_maintenance_session_index', '0');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: ['session_indexing_backfill:skipped_no_session_db'],
    tasks_skipped: ['session_indexing_backfill'], budget_exceeded: true, duration_ms: 1 }));
  meta(db, 'session_index_last_run', '{');
  const report = await status(h), notes = report.anomalies.join('\n');
  expect(notes).toContain('Session-index last run unknown: unreadable record');
  expect(notes).toContain('Last maintenance run skipped session_indexing_backfill');
  expect(notes).toContain('Last maintenance run exceeded its budget');
  expect(notes).not.toContain('session_indexing_backfill:skipped_no_session_db');
});
