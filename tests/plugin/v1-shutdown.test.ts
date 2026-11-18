import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// CP-stm-107 P1 F1: the v1 signal handler calls shutdownPlugin and exits without
// awaiting it. Gate a real startup provider batch so this cannot pass on idle shutdown.
const childSource = String.raw`
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, runDir] = process.argv.slice(2);
for (const dir of ['home', 'config', 'state', 'data', 'cache', 'oc-config', 'project'])
  mkdirSync(join(runDir, dir), { recursive: true });
const projectPath = join(runDir, 'project');
writeFileSync(join(projectPath, 'sams.json'), JSON.stringify({ federation_root: false, debug: false, file_include_patterns: [] }));
const { initializePlugin, shutdownPlugin } = await import(pathToFileURL(join(root, 'src/plugin/index.ts')).href);
const { MockEmbeddingProvider } = await import(pathToFileURL(join(root, 'src/write/embedding.ts')).href);
const provider = new MockEmbeddingProvider();
const embed = provider.embedDocumentBatch.bind(provider);
let entered;
const inFlight = new Promise(resolve => { entered = resolve; });
const gate = new Promise(() => {});
provider.embedDocumentBatch = async texts => { entered(); await gate; return embed(texts); };
const state = initializePlugin({ projectPath, environment: process.env, embeddingProvider: provider });
state.db.exec("INSERT INTO state_entries (id,entry_id,type,title,content,actor_type,embedding_status) VALUES (9301,'v1-shutdown-pending','observation','pending','shutdown regression','agent','pending')");
const backfillInFlight = await Promise.race([inFlight.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 5000))]);
const usable = db => { try { db.query('SELECT 1').get(); return true; } catch { return false; } };
const result = shutdownPlugin(state);
console.log('CP107-V1-SHUTDOWN ' + JSON.stringify({ backfillInFlight, returnsPromise: result instanceof Promise,
  returnsUndefined: result === undefined, openConnections: [state.db, state.readDb, state.internalDb].filter(usable).length,
  initialized: state.initialized, trackedTasks: state.backgroundTasks?.size ?? null }));
process.exit(0);
`;

test('v1 shutdown closes synchronously with startup backfill in flight and leaves no WAL on exit', () => {
  const root = process.env.CP107_V1_ROOT ?? resolve(import.meta.dir, '../..');
  const runDir = mkdtempSync(join(tmpdir(), 'cp107-v1-shutdown-'));
  writeFileSync(join(runDir, 'owner.json'), JSON.stringify({ owner: 'CP-stm-107 P1 v1-shutdown.test.ts', pid: process.pid, root }));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'WINDIR', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'])
    if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, {
    HOME: join(runDir, 'home'), USERPROFILE: join(runDir, 'home'),
    XDG_CONFIG_HOME: join(runDir, 'config'), XDG_STATE_HOME: join(runDir, 'state'),
    XDG_DATA_HOME: join(runDir, 'data'), XDG_CACHE_HOME: join(runDir, 'cache'),
    OPENCODE_CONFIG_DIR: join(runDir, 'oc-config'), SAMS_TEST_PROCESS: '1', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  });
  const childPath = join(runDir, 'child.ts');
  writeFileSync(childPath, childSource);
  try {
    const child = spawnSync(process.execPath, ['--no-env-file', childPath, root, runDir], {
      cwd: root, env, encoding: 'utf8', timeout: 15_000,
    });
    const line = child.stdout.split(/\r?\n/).find(line => line.startsWith('CP107-V1-SHUTDOWN '));
    const observation = line ? JSON.parse(line.slice('CP107-V1-SHUTDOWN '.length)) : null;
    const wal = join(runDir, 'project/.state/sams.db-wal');
    const walBytes = existsSync(wal) ? statSync(wal).size : 0;
    console.log('CP107-V1-RESULT ' + JSON.stringify({ root, observation, walBytes, exit: child.status }));
    expect({ error: child.error?.message, status: child.status, stderr: child.status ? child.stderr : '' })
      .toEqual({ error: undefined, status: 0, stderr: '' });
    expect(observation).toEqual({ backfillInFlight: true, returnsPromise: false, returnsUndefined: true,
      openConnections: 0, initialized: false, trackedTasks: null });
    expect(walBytes).toBe(0);
  } finally {
    // Only this test's owned root, after spawnSync has reaped the child.
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
