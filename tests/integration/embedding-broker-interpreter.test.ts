import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect } from 'node:net';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import {
  BROKER_CONDITIONS, INTERPRETER_METADATA_CAP_BYTES, INTERPRETER_PROBE_SCRIPT, INTERPRETER_PROOF_TIMEOUT_MS,
  buildBrokerLaunchSpec, executingInterpreterProof, interpreterProbeEnvironment,
  qualifyBrokerInterpreter, interpreterProofMatches,
  type InterpreterProbeChild, type InterpreterProbeRequest, type InterpreterProbeSpawner,
} from '../../src/embedding/broker/launch.js';
import { spawnTestInterpreterProbe } from '../fixtures/broker-interpreter-fixture.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
import { BrokerClient, type AutoStartConfig } from '../../src/embedding/broker/client.js';
import { buildComparedCore, RUNTIME_DEFAULT_SESSION_OPTIONS } from '../../src/embedding/broker/execution-profile.js';
import { initialGenerations, readGenerations, writeEndpoint, writeGenerations, writeSupervisorExit, writeToken } from '../../src/embedding/broker/failure-record.js';
import { createSupervisorSpawn, freshEndpointName } from '../../src/embedding/broker/election.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { generateToken } from '../../src/embedding/broker/protocol.js';
import { createCustodyTreeOps } from '../../src/embedding/broker/monitor.js';
import { BrokerWorkerHost } from '../../src/embedding/broker/worker-host.js';
import { runSupervisor } from '../../src/embedding/broker/supervisor.js';
import { EXIT_SUPERVISOR_START_REFUSED } from '../../src/embedding/broker/constants.js';

const ROOT = mkdtempSync(join(getCurrentIsolationLayout().temp, 'cp093-interpreter-'));
const IS_WINDOWS = process.platform === 'win32';
const SRC = resolve(import.meta.dir, '../../src/embedding/broker');
const WORKER = resolve(import.meta.dir, '../fixtures/embedding-broker/interpreter-worker.ts');
// Explicit task-owned copy of a real compiled host. Never execute a canonical
// checkout's artifact merely because that path happens to exist on this machine.
const COMPILED_OPENCODE = process.env.SAMS_TEST_COMPILED_OPENCODE ?? '';
const COMPILED_AVAILABLE = IS_WINDOWS && COMPILED_OPENCODE !== '' && existsSync(COMPILED_OPENCODE);
if (IS_WINDOWS && !COMPILED_AVAILABLE) console.warn('[CP093 WB] no explicit owned compiled host: compiled gates UNRUN');
const PROFILE = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:aa', tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean', normalize: true,
  dimensions: 768, dtype: 'q8', executionProvider: 'cpu', transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3',
  os: 'windows', arch: 'x64', sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
});
const OWNED_RUNTIMES: string[] = [];
const CLIENTS: BrokerClient[] = [];

afterEach(async () => {
  for (const client of CLIENTS.splice(0)) client.close();
  if (IS_WINDOWS && OWNED_RUNTIMES.length > 0) {
    const { createWindowsCustodyBackend } = await import('../../src/embedding/broker/adapter-win32.js');
    const backend = createWindowsCustodyBackend();
    const tree = createCustodyTreeOps(backend);
    for (const dir of OWNED_RUNTIMES.splice(0)) {
      await tree.terminateTree(dir);
      let dead = false;
      const deadline = Date.now() + 5_000;
      do {
        dead = await tree.treeLiveness(dir) === 'dead';
        if (!dead) await Bun.sleep(25);
      } while (!dead && Date.now() < deadline);
      expect(dead).toBe(true);
    }
  }
});
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function newRuntime(name: string): string {
  const dir = makeRuntimeFolder(join(ROOT, name));
  mkdirSync(join(dir, 'run'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'profile.json'), JSON.stringify(PROFILE));
  OWNED_RUNTIMES.push(dir);
  return dir;
}

function snapshotRecords(dir: string): Record<string, string | null> {
  return Object.fromEntries(['generations', 'supervisor-exit', 'token', 'endpoint'].map(name => {
    const path = join(dir, name);
    return [name, existsSync(path) ? readFileSync(path).toString('hex') : null];
  }));
}

function completedProbe(stdout: string, stderr = '', code = 0): InterpreterProbeChild {
  const stream = (text: string) => new ReadableStream<Uint8Array>({ start(controller) {
    if (text) controller.enqueue(Buffer.from(text)); controller.close();
  } });
  return { stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(code), kill() {} };
}
function metadata(request: InterpreterProbeRequest, change: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'sams.broker.interpreter/1', challenge: request.commandLine.at(-1), bun: Bun.version,
    platform: process.platform, arch: process.arch, mode: 'bun-script', conditions: ['browser'], ...change,
  }) + '\n';
}
function timeoutProbe(onKill: () => void): InterpreterProbeChild {
  let done!: (code: number) => void;
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  let stderr!: ReadableStreamDefaultController<Uint8Array>;
  const exited = new Promise<number>(resolve => { done = resolve; });
  return {
    stdout: new ReadableStream({ start(controller) { stdout = controller; } }),
    stderr: new ReadableStream({ start(controller) { stderr = controller; } }), exited,
    kill() { onKill(); stdout.close(); stderr.close(); done(137); },
  };
}
function makeClient(dir: string, name: string, interpreterPath: string, spawn?: InterpreterProbeSpawner): BrokerClient {
  const autoStart: AutoStartConfig = {
    supervisorEntry: join(SRC, 'supervisor-main.ts'), workerEntry: WORKER,
    cacheRoot: join(dir, 'cache'), buildIdentity: name, executionProvider: 'cpu', interpreterPath,
    startWaitMs: 10_000, startPollMs: 25, lockWaitMs: 5_000,
    failureBound: { threshold: 3, windowMs: 600_000, cooldownMs: 300_000 },
  };
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only' }, {
    verifyAcl: () => true, nowMs: Date.now,
    connect: endpoint => new Promise((resolve, reject) => {
      const socket = connect(endpoint);
      socket.once('connect', () => resolve(socket)); socket.once('error', reject);
    }),
    availability: new AvailabilitySeam(), autoStart, interpreterProbeSpawn: spawn,
  });
  CLIENTS.push(client);
  return client;
}
const serve = (client: BrokerClient) => client.embed({ kind: 'query', texts: ['public WB fixture'], serviceClass: 'background' });
async function waitFor(predicate: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!predicate() && Date.now() < end) await Bun.sleep(25);
  return predicate();
}
function workerStarts(dir: string): Array<{ pid: number; executable: string; mode: string; conditions: string[] }> {
  const path = join(dir, 'worker-starts.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
function ordinaryProfileSnapshot(): string[] {
  const layout = getCurrentIsolationLayout();
  const rows: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const stat = statSync(path, { bigint: true });
      rows.push(path + (entry.isDirectory() ? '/' : `:${stat.size}:${stat.mtimeNs}`));
      if (entry.isDirectory()) visit(path);
    }
  };
  for (const root of [layout.home, layout.appData, layout.localAppData, layout.xdgConfigHome,
    layout.xdgDataHome, layout.xdgStateHome, layout.xdgCacheHome]) visit(root);
  return rows.sort();
}

describe('CP-stm-093 A2 — interpreter script proof', () => {
  test('source Bun executes the fixed metadata script under explicit mode and conditions', async () => {
    const result = await qualifyBrokerInterpreter({ buildIdentity: 'cp093-source-positive', spawn: spawnTestInterpreterProbe });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proof.bunVersion).toBe(Bun.version);
      expect(interpreterProofMatches(result.proof)).toBe(true);
      expect(result.proof.conditions).toEqual(['browser']);
    }
  });

  test.if(COMPILED_AVAILABLE)('real compiled OpenCode executes the fixed metadata script, not its application', async () => {
    const result = await qualifyBrokerInterpreter({ interpreterPath: COMPILED_OPENCODE,
      buildIdentity: 'cp093-compiled-metadata-positive', spawn: spawnTestInterpreterProbe });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(interpreterProofMatches(result.proof, COMPILED_OPENCODE)).toBe(true);
      console.log('CP093_WB_COMPILED_METADATA', JSON.stringify({ executable: result.proof.path,
        bun: result.proof.bunVersion, mode: result.proof.mode, conditions: result.proof.conditions }));
    }
  });

  test('proofs coalesce and share a positive identity/build/conditions cache across module copies', async () => {
    let starts = 0;
    const options = { buildIdentity: 'cp093-coalesced', spawn: ((request) => { starts++; return spawnTestInterpreterProbe(request); }) as InterpreterProbeSpawner };
    const results = await Promise.all(Array.from({ length: 12 }, () => qualifyBrokerInterpreter(options)));
    expect(results.every(result => result.ok)).toBe(true);
    const copy = await import(pathToFileURL(join(SRC, 'launch.ts')).href + '?cp093-independent-module-copy');
    expect((await copy.qualifyBrokerInterpreter(options)).ok).toBe(true);
    expect(starts).toBe(1);
    expect((await qualifyBrokerInterpreter({ ...options, buildIdentity: 'cp093-other-build' })).ok).toBe(true);
    expect(starts).toBe(2);
  });

  test('the probe environment redirects every profile/temp root and inherits only three system keys', () => {
    const root = join(ROOT, 'probe-env'); mkdirSync(root);
    const env = interpreterProbeEnvironment(root, {
      SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', PATHEXT: '.EXE',
      HOME: 'ambient-home', USERPROFILE: 'ambient-profile', LOCALAPPDATA: 'ambient-local',
      PATH: 'ambient-path', NODE_OPTIONS: '--inspect', BUN_OPTIONS: '--preload=ambient', BUN_BE_BUN: '0',
    });
    const roots = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
      'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];
    expect(Object.keys(env).sort()).toEqual([...roots, 'SystemRoot', 'windir', 'PATHEXT', 'BUN_BE_BUN'].sort());
    for (const key of roots) expect(env[key]).toBe(join(root, key.toLowerCase()));
    expect(env.BUN_BE_BUN).toBe('1');
    for (const excluded of ['PATH', 'NODE_OPTIONS', 'BUN_OPTIONS', 'HOMEDRIVE', 'HOMEPATH']) expect(env[excluded]).toBeUndefined();
  });

  for (const [name, change] of [
    ['wrong-executable', { bun: null }], ['mode-ignored', { mode: null }],
    ['wrong-challenge', { challenge: 'another invocation' }], ['wrong-conditions', { conditions: [] }],
  ] as const) test(`a completed ${name} is an uncounted preflight refusal`, async () => {
    const result = await qualifyBrokerInterpreter({ buildIdentity: `cp093-${name}`, spawn: request => completedProbe(metadata(request, change)) });
    expect(result).toEqual({ ok: false, detail: { cause: 'probe_response_invalid', retryable: false, action: 'select_script_capable_bun' } });
  });

  for (const [name, output] of [
    ['malformed', '{not json}\n'], ['oversized', 'x'.repeat(INTERPRETER_METADATA_CAP_BYTES + 1)],
  ]) test(`${name} metadata never becomes a proof`, async () => {
    const result = await qualifyBrokerInterpreter({ buildIdentity: `cp093-${name}`, spawn: () => completedProbe(output!) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail.cause).toBe('probe_response_invalid');
  });

  test('an empty non-answer remains retryable and is not negatively cached', async () => {
    const options = { buildIdentity: 'cp093-empty-non-answer', spawn: () => completedProbe('') };
    expect(await qualifyBrokerInterpreter(options)).toEqual({ ok: false, detail: { cause: 'probe_failed', retryable: true, action: 'retry_preflight' } });
    expect((await qualifyBrokerInterpreter({ ...options, spawn: spawnTestInterpreterProbe })).ok).toBe(true);
  });

  test('an unanswered kill cannot wedge proof or pile up children; captured ownership clears on exit', async () => {
    let finish!: () => void;
    let probeRoot = '';
    let starts = 0;
    let kills = 0;
    const spawn: InterpreterProbeSpawner = request => {
      starts++;
      probeRoot = resolve(request.cwd, '..');
      let stdout!: ReadableStreamDefaultController<Uint8Array>;
      let stderr!: ReadableStreamDefaultController<Uint8Array>;
      const exited = new Promise<number>(resolveExit => {
        finish = () => { stdout.close(); stderr.close(); resolveExit(137); };
      });
      return {
        stdout: new ReadableStream({ start(controller) { stdout = controller; } }),
        stderr: new ReadableStream({ start(controller) { stderr = controller; } }), exited,
        kill() { kills++; /* Deliberately no exit witness until finish(). */ },
      };
    };
    const buildIdentity = 'cp093-kill-unanswered';
    let alarm: number | ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        qualifyBrokerInterpreter({ buildIdentity, spawn }),
        new Promise<undefined>(resolveTimeout => { alarm = setTimeout(resolveTimeout, 2_750); }),
      ]);
      expect(result).toEqual({ ok: false, detail: { cause: 'probe_timeout', retryable: true, action: 'retry_preflight' } });
      if (!result) throw new Error('interpreter proof wedged after kill');
      expect(kills).toBe(1);
      expect(existsSync(probeRoot)).toBe(true);
      expect(await qualifyBrokerInterpreter({ buildIdentity, spawn })).toEqual(result);
      expect(starts).toBe(1); // No second child while the first remains captured and unreaped.
    } finally {
      if (alarm) clearTimeout(alarm);
      finish();
      expect(await waitFor(() => !existsSync(probeRoot), 1_000)).toBe(true);
    }
    const recovered = await qualifyBrokerInterpreter({ buildIdentity, spawn: request => {
      starts++; return spawnTestInterpreterProbe(request);
    } });
    expect(recovered.ok).toBe(true);
    expect(starts).toBe(2);
  }, 8_000);

  test('file change during an otherwise valid proof invalidates it before any launch', async () => {
    const candidate = join(ROOT, 'identity-candidate'); writeFileSync(candidate, 'version one');
    const result = await qualifyBrokerInterpreter({ interpreterPath: candidate, buildIdentity: 'cp093-identity-change', spawn: request => {
      writeFileSync(candidate, 'changed version two');
      return completedProbe(metadata(request));
    } });
    expect(result).toEqual({ ok: false, detail: { cause: 'interpreter_changed', retryable: true, action: 'retry_preflight' } });
  });

  test('matching identity, mode and conditions are all required; path equality alone is not proof', async () => {
    const result = await qualifyBrokerInterpreter({ buildIdentity: 'cp093-matches', spawn: spawnTestInterpreterProbe });
    expect(result.ok).toBe(true); if (!result.ok) return;
    expect(interpreterProofMatches({ ...result.proof, mode: 'application' } as never)).toBe(false);
    expect(interpreterProofMatches({ ...result.proof, fileIdentity: 'wrong-file' })).toBe(false);
    expect(interpreterProofMatches({ ...result.proof, conditions: [] })).toBe(false);
    expect(interpreterProofMatches(result.proof, process.execPath, BROKER_CONDITIONS, 'different-build')).toBe(false);
    expect(() => executingInterpreterProof(import.meta.path, 'not-a-supervisor-script')).toThrow();
    const script = join(ROOT, 'present-target.ts'); writeFileSync(script, '// no execution');
    const cwd = join(ROOT, 'builder-cwd'); mkdirSync(cwd, { mode: 0o700 });
    expect(buildBrokerLaunchSpec({ scriptPath: script, workingDirectory: cwd, cacheRoot: ROOT }).ok).toBe(false);
    expect(buildBrokerLaunchSpec({ scriptPath: script, workingDirectory: cwd, cacheRoot: ROOT, interpreterProof: result.proof }).ok).toBe(true);
    const config = { workerEntry: script, workingDirectory: cwd, cacheRoot: ROOT, executionProvider: 'cpu' as const };
    expect(() => new BrokerWorkerHost(config as never, {} as never)).toThrow(/before counted startup/);
    expect(() => new BrokerWorkerHost({ ...config, interpreterProof: result.proof }, {} as never)).not.toThrow();
  });

  test('proof never implicitly selects another interpreter; only a qualified explicit override may do so', async () => {
    const alternate = join(ROOT, 'explicit-alternate'); writeFileSync(alternate, 'public fake interpreter identity');
    const buildIdentity = 'cp093-default-is-running-interpreter';
    const result = await qualifyBrokerInterpreter({ interpreterPath: alternate, buildIdentity,
      spawn: request => completedProbe(metadata(request)) });
    expect(result.ok).toBe(true); if (!result.ok) return;
    const config = { workerEntry: WORKER, workingDirectory: ROOT, cacheRoot: ROOT, executionProvider: 'cpu' as const,
      interpreterProof: result.proof };
    expect(() => new BrokerWorkerHost(config, {} as never)).toThrow(/before counted startup/);
    expect(() => new BrokerWorkerHost({ ...config, interpreterPath: alternate }, {} as never)).not.toThrow();
    const supervisor = { ...config, supervisorEntry: join(SRC, 'supervisor-main.ts'), buildIdentity, idleShutdownMs: 60_000 };
    expect(() => createSupervisorSpawn(supervisor, {} as never)).toThrow(/before election/);
    expect(() => createSupervisorSpawn({ ...supervisor, interpreterPath: alternate }, {} as never)).not.toThrow();
    expect(await runSupervisor({ buildIdentity } as never, { interpreterProof: result.proof } as never))
      .toBe(EXIT_SUPERVISOR_START_REFUSED);
  });

  test('executing-script receipts require actual main identity, explicit mode and browser conditions', async () => {
    const dir = join(ROOT, 'receipt-guards'); mkdirSync(dir);
    const script = join(dir, 'receipt.ts');
    const other = join(dir, 'other.ts'); writeFileSync(other, '// different script identity');
    writeFileSync(script, `import { executingInterpreterProof } from ${JSON.stringify(pathToFileURL(join(SRC, 'launch.ts')).href)};
try {
  const path = process.argv.at(-1) === 'wrong-main' ? ${JSON.stringify(other)} : import.meta.path;
  const proof = executingInterpreterProof(path, 'cp093-executing-receipt');
  console.log(JSON.stringify({ source: proof.source, mode: proof.mode, conditions: proof.conditions }));
} catch { console.log(JSON.stringify({ refused: true })); process.exitCode = 1; }
`);
    const env = interpreterProbeEnvironment(dir);
    for (const arm of ['positive', 'missing-mode', 'wrong-conditions', 'wrong-main'] as const) {
      const childEnv = { ...env }; if (arm === 'missing-mode') delete childEnv.BUN_BE_BUN;
      const child = Bun.spawn([process.execPath, '--no-env-file',
        `--conditions=${arm === 'wrong-conditions' ? 'other' : 'browser'}`, script, arm],
      { cwd: dir, env: childEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [code, output, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(stderr).toBe('');
      expect(code).toBe(arm === 'positive' ? 0 : 1);
      expect(JSON.parse(output)).toEqual(arm === 'positive'
        ? { source: 'executing-script', mode: 'bun-script', conditions: ['browser'] } : { refused: true });
    }
  });

  test('a real late metadata child is killed and reaped, never cached, then the same key succeeds', async () => {
    let captured: ReturnType<typeof Bun.spawn> | undefined;
    let exited = false;
    let probeRoot = '';
    const result = await qualifyBrokerInterpreter({ buildIdentity: 'cp093-real-late-child', spawn: request => {
      probeRoot = resolve(request.cwd, '..');
      const command = request.commandLine.map(arg => arg === INTERPRETER_PROBE_SCRIPT
        ? `setTimeout(() => {${INTERPRETER_PROBE_SCRIPT}}, ${INTERPRETER_PROOF_TIMEOUT_MS + 500});` : arg);
      const child = Bun.spawn(command, { cwd: request.cwd, env: { ...request.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      captured = child;
      void child.exited.then(() => { exited = true; });
      return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => { child.kill(); } };
    } });
    expect(result).toEqual({ ok: false, detail: { cause: 'probe_timeout', retryable: true, action: 'retry_preflight' } });
    expect(captured).toBeDefined();
    expect(await waitFor(() => exited && !existsSync(probeRoot), 1_000)).toBe(true);
    // Bun keeps exitCode null for signal termination; exited is the captured reap witness.
    expect(Number.isInteger(await captured!.exited)).toBe(true);
    expect((await qualifyBrokerInterpreter({ buildIdentity: 'cp093-real-late-child', spawn: spawnTestInterpreterProbe })).ok).toBe(true);
  }, 10_000);

  test('ordinary-profile predicate detects an application write through a leaked parent HOME', async () => {
    const layout = getCurrentIsolationLayout();
    const name = 'cp093-profile-predicate-public-control';
    const sentinel = join(layout.home, name);
    const before = ordinaryProfileSnapshot();
    try {
      const result = await qualifyBrokerInterpreter({ buildIdentity: 'cp093-profile-positive-control', spawn: request => {
        const env: Record<string, string> = { ...request.env, HOME: layout.home }; delete env.BUN_BE_BUN;
        const script = `require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, '${name}'), 'public control'); console.log('application, not metadata');`;
        const command = request.commandLine.map(arg => arg === INTERPRETER_PROBE_SCRIPT ? script : arg);
        const child = Bun.spawn(command, { cwd: request.cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
        return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => { child.kill(); } };
      } });
      expect(result.ok).toBe(false);
      expect(existsSync(sentinel)).toBe(true);
      expect(ordinaryProfileSnapshot()).not.toEqual(before);
    } finally { rmSync(sentinel, { force: true }); }
    expect(ordinaryProfileSnapshot()).toEqual(before);
  });

  test('ordinary-profile predicate detects equal-size changes when modification metadata changes', () => {
    const sentinel = join(getCurrentIsolationLayout().home, 'cp093-same-size-public-control');
    try {
      writeFileSync(sentinel, 'public-A');
      const before = ordinaryProfileSnapshot();
      const size = statSync(sentinel).size;
      writeFileSync(sentinel, 'public-B');
      const stat = statSync(sentinel);
      // Ensure opposite metadata even on filesystems with a coarse timestamp quantum.
      utimesSync(sentinel, stat.atimeMs / 1000, (stat.mtimeMs + 2_000) / 1000);
      expect(statSync(sentinel).size).toBe(size);
      expect(ordinaryProfileSnapshot()).not.toEqual(before);
    } finally { rmSync(sentinel, { force: true }); }
  });

  test.if(COMPILED_AVAILABLE)('mode-ignored real OpenCode refuses with unchanged parent-environment profile metadata', async () => {
    const before = ordinaryProfileSnapshot();
    let probeRoot: string | undefined;
    const result = await qualifyBrokerInterpreter({ interpreterPath: COMPILED_OPENCODE, buildIdentity: 'cp093-real-mode-ignored', spawn: request => {
      probeRoot = resolve(request.cwd, '..');
      for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
        'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
        expect(request.env[key]?.startsWith(probeRoot + '\\')).toBe(true);
      }
      // Deliberately ignore the required mode, so the compiled APPLICATION runs instead.
      const env = { ...request.env }; delete env.BUN_BE_BUN;
      const child = Bun.spawn([...request.commandLine], { cwd: request.cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => { child.kill(); } };
    } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(['probe_failed', 'probe_timeout', 'probe_response_invalid']).toContain(result.detail.cause);
    expect(probeRoot).toBeDefined();
    expect(await waitFor(() => !existsSync(probeRoot!), 1_000)).toBe(true);
    expect(ordinaryProfileSnapshot()).toEqual(before);
    // This calibrated snapshot tests ordinary environment discovery, not Windows known-folder
    // APIs or a whole-OS file-access trace. The closed environment is not an executable sandbox.
  }, 15_000);

  for (const root of ['election', 'repair'] as const) test.if(IS_WINDOWS)(`${root}: five 2000ms timeouts preserve all records, then the same process reaches real service`, async () => {
    const dir = newRuntime(`timeout-${root}`);
    writeGenerations(dir, initialGenerations()); writeSupervisorExit(dir, 'idle');
    if (root === 'repair') { writeToken(dir, generateToken()); writeEndpoint(dir, freshEndpointName(dir)); }
    const before = snapshotRecords(dir);
    let starts = 0; let reaps = 0;
    const client = makeClient(dir, `cp093-five-${root}`, process.execPath, request => {
      starts++;
      return starts <= 5 ? timeoutProbe(() => { reaps++; }) : spawnTestInterpreterProbe(request);
    });
    for (let i = 0; i < 5; i++) {
      // Three waiting calls share the first establishment/proof; subsequent calls retry it.
      const results = i === 0 ? await Promise.all([serve(client), serve(client), serve(client)]) : [await serve(client)];
      for (const result of results) expect(result).toEqual([null]);
      expect(snapshotRecords(dir)).toEqual(before);
      expect(client.lastInterpreterPreflight()).toEqual({ cause: 'probe_timeout', retryable: true, action: 'retry_preflight' });
      expect(client.lastRepairTrace()).toEqual([]);
      expect(workerStarts(dir)).toHaveLength(0);
    }
    expect(starts).toBe(5); expect(reaps).toBe(5);
    const vectors = await serve(client);
    expect(vectors?.[0]?.[0]).toBe(1);
    expect(starts).toBe(6); expect(client.lastInterpreterPreflight()).toBeNull();
    const record = readGenerations(dir); expect(record.status).toBe('ok');
    if (record.status === 'ok') { expect(record.record.generationsOpened).toBe(1); expect(record.record.failureCount).toBe(0); }
    if (root === 'repair') expect(client.lastRepairTrace()).toContain('repair_successor_elected');
  }, 60_000);

  for (const [name, executable, available] of [
    ['source', process.execPath, IS_WINDOWS], ['compiled-opencode', COMPILED_OPENCODE, COMPILED_AVAILABLE],
  ] as const) test.if(available)(`${name}: both production consumers serve cold and replacement with zero worker probes`, async () => {
    const dir = newRuntime(`consumers-${name}`);
    let probeStarts = 0;
    const client = makeClient(dir, `cp093-consumers-${name}`, executable, request => {
      probeStarts++; return spawnTestInterpreterProbe(request);
    });
    expect((await serve(client))?.[0]?.[0]).toBe(1);
    const first = workerStarts(dir); expect(first).toHaveLength(1);
    expect(first[0]!.mode).toBe('1'); expect(first[0]!.conditions).toContain('--conditions=browser');
    const qualified = await qualifyBrokerInterpreter({ interpreterPath: executable, buildIdentity: `cp093-consumers-${name}`, spawn: spawnTestInterpreterProbe });
    expect(qualified.ok).toBe(true);
    if (qualified.ok) expect(interpreterProofMatches(qualified.proof, executable, BROKER_CONDITIONS, `cp093-consumers-${name}`)).toBe(true);
    writeFileSync(join(dir, 'worker-die'), 'one controlled replacement');
    expect(await waitFor(() => workerStarts(dir).length === 2)).toBe(true);
    // The start log precedes GO/READY. Requests during replacement may truthfully refuse;
    // later ordinary work must recover, rather than pretending the start log means READY.
    let vectors = await serve(client);
    const readyDeadline = Date.now() + 5_000;
    while (vectors?.[0]?.[0] !== 1 && Date.now() < readyDeadline) {
      await Bun.sleep(25);
      vectors = await serve(client);
    }
    expect(vectors?.[0]?.[0]).toBe(1);
    expect(workerStarts(dir)).toHaveLength(2);
    // Only the CLIENT owns the concrete metadata spawner. No supervisor/worker metadata path.
    expect(probeStarts).toBe(1);
    for (const start of workerStarts(dir)) expect(resolve(start.executable).toLowerCase()).toBe(resolve(executable).toLowerCase());
  }, 45_000);
});
