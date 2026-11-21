import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildIsolatedProcessEnvironment,
  createIsolationLayout,
  getCurrentIsolationLayout,
  getCurrentIsolationRoot,
  type IsolationLayout,
} from './harness.js';
import {
  CLEANUP_RETRY_BUDGET_MS,
  CLEANUP_RECORD_PREFIX,
  CLEANUP_RETRY_DELAYS_MS,
  createOwnedRunRoot,
  getNamespaceParent,
  getRunNamespace,
  INFRASTRUCTURE_EXIT_CODE,
  INFRASTRUCTURE_RECORD_PREFIX,
  parseDescriptor,
  publishRunMarker,
  removeOwnedRun,
  serializeDescriptor,
  validateSupervisorDescriptor,
  type OwnedRunRoot,
  type PublishedRun,
} from './supervision.js';
import {
  createBoundedSignalForwarder,
  DEFAULT_TEST_TIMEOUT_MS,
  runSupervisor,
  SIGNAL_GRACE_MS,
  SUPERVISOR_TEST_SIGNAL_MESSAGE,
  validateForwardedTestArguments,
  validateSelectorTopology,
  withDefaultTestTimeout,
  type ChildHandle,
  type SignalForwarder,
  type SupervisorRuntime,
} from './supervisor.js';

const ROOT = resolve(import.meta.dir, '../..');
const SUPERVISED_FIXTURE = 'tests/isolation/fixtures/supervised-probe.test.ts';
const RAW_FIXTURE = 'tests/isolation/fixtures/raw-preload-probe.test.ts';
const SIGNAL_FIXTURE = 'tests/isolation/fixtures/signal-supervisor-probe.test.ts';

interface CollectedProcess {
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function exactFixtureLayout(label: string) {
  return createIsolationLayout(join(getCurrentIsolationRoot(), `${label}-${randomUUID()}`));
}

function isolatedEnvironment(
  layout: ReturnType<typeof createIsolationLayout>,
  metadata: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return buildIsolatedProcessEnvironment(layout, undefined, metadata);
}

async function collect(child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): Promise<CollectedProcess> {
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const signal = child.signalCode;
  await child[Symbol.asyncDispose]();
  return { code, signal, stdout, stderr };
}

function spawnPackage(arguments_: readonly string[], environment: NodeJS.ProcessEnv) {
  return Bun.spawn([
    process.execPath,
    '--no-env-file',
    'run',
    'test',
    '--',
    ...arguments_,
  ], {
    cwd: ROOT,
    env: environment,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function spawnRawTest(arguments_: readonly string[], environment: NodeJS.ProcessEnv) {
  return Bun.spawn([process.execPath, '--no-env-file', 'test', ...arguments_], {
    cwd: ROOT,
    env: environment,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function probeFrom(output: string): {
  root: string;
  temp: string;
  expectedTemp: string;
  argv: string[];
  execArgv: string[];
  bunArgv: string[];
  marker: string;
  markerPresent: boolean;
} {
  const match = output.match(/SAMS_TEST_PROBE (\{[^\r\n]+\})/u);
  if (!match) throw new Error(`Missing SAMS_TEST_PROBE record in output:\n${output}`);
  return JSON.parse(match[1]!) as ReturnType<typeof probeFrom>;
}

function monitorJsonLine<T>(stream: ReadableStream<Uint8Array>, prefix: string): {
  ready: Promise<T>;
  output: Promise<string>;
} {
  let resolveReady!: (value: T) => void;
  let rejectReady!: (error: unknown) => void;
  let readySettled = false;
  const ready = new Promise<T>((resolveReadyPromise, rejectReadyPromise) => {
    resolveReady = resolveReadyPromise;
    rejectReady = rejectReadyPromise;
  });
  const output = (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (!readySettled) {
          const start = text.indexOf(prefix);
          const end = start === -1 ? -1 : text.indexOf('\n', start);
          if (start !== -1 && end !== -1) {
            readySettled = true;
            resolveReady(JSON.parse(text.slice(start + prefix.length, end)) as T);
          }
        }
      }
      text += decoder.decode();
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(`Missing ${prefix.trim()} record`));
      }
      return text;
    } catch (error) {
      if (!readySettled) {
        readySettled = true;
        rejectReady(error);
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  })();
  return { ready, output };
}

function quietSignals(): SignalForwarder {
  return { attach() {}, requestedSignal: () => null, close() {} };
}

function fakeChild(code: number): ChildHandle {
  return {
    pid: 4242,
    exited: Promise.resolve(code),
    exitCode: code,
    signalCode: null,
    kill() {},
    async dispose() {},
  };
}

function testRuntime(
  stderr: string[],
  overrides: Partial<SupervisorRuntime> = {},
): SupervisorRuntime {
  const base: SupervisorRuntime = {
    createRun: callback => createOwnedRunRoot(callback),
    publishMarker: publishRunMarker,
    spawnChild: () => fakeChild(0),
    cleanupMarked: run => removeOwnedRun({ kind: 'marked', run }),
    cleanupMarkerless: run => removeOwnedRun({ kind: 'markerless', run }),
    writeStderr: line => { stderr.push(line); },
    createSignalForwarder: quietSignals,
  };
  return { ...base, ...overrides };
}

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function thrownValueWithThrowingCodeGetter(): object {
  return Object.defineProperty({}, 'code', {
    get() { throw new Error('code getter failed'); },
  });
}

describe('CP-064 reduced test supervisor', () => {
  test('AT-01 raw bun test fails before root creation or test-module load', async () => {
    const layout = exactFixtureLayout('cp064-at01');
    const sentinel = join(layout.temp, 'raw-module-loaded.txt');
    const namespace = getRunNamespace(realpathSync.native(layout.temp));
    try {
      const result = await collect(spawnRawTest(
        [RAW_FIXTURE],
        isolatedEnvironment(layout, { SAMS_TEST_RAW_PRELOAD_SENTINEL: sentinel }),
      ));
      expect(result.code).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain('use `bun run test`');
      expect(existsSync(sentinel)).toBe(false);
      expect(existsSync(namespace)).toBe(false);
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  test('AT-02 and AT-10 focused package invocation forwards selectors once and removes its exact root', async () => {
    const layout = exactFixtureLayout('cp064-at02');
    try {
      const result = await collect(spawnPackage(
        [SUPERVISED_FIXTURE, '-t', 'CP064_FOCUSED', '--timeout=5000'],
        isolatedEnvironment(layout),
      ));
      expect(result.code, result.stderr).toBe(0);
      const probe = probeFrom(result.stdout);
      expect(probe.temp).toBe(probe.expectedTemp);
      expect(probe.argv.filter(argument => argument.replaceAll('\\', '/').endsWith(SUPERVISED_FIXTURE)))
        .toHaveLength(1);
      expect(probe.markerPresent).toBe(true);
      expect(existsSync(probe.marker)).toBe(false);
      expect(existsSync(probe.root)).toBe(false);
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  test('AT-03 child numeric results remain exact while normal cleanup succeeds', async () => {
    const stderr: string[] = [];
    let created: OwnedRunRoot | null = null;
    const runtime = testRuntime(stderr, {
      createRun(callback) {
        created = createOwnedRunRoot(callback);
        return created;
      },
      spawnChild: () => fakeChild(23),
    });
    const result = await runSupervisor([], runtime);
    expect(result).toBe(23);
    expect(created).not.toBeNull();
    expect(existsSync(created!.exactRoot)).toBe(false);
    expect(stderr).toEqual([]);

  });

  test('AT-04 and AT-05 cleanup exhaustion is separate from child zero or nonzero result', async () => {
    for (const childCode of [0, 29]) {
      const stderr: string[] = [];
      let published: PublishedRun | null = null;
      const runtime = testRuntime(stderr, {
        publishMarker(run) {
          published = publishRunMarker(run);
          return published;
        },
        spawnChild: () => fakeChild(childCode),
        cleanupMarked: async () => ({
          ok: false,
          attempts: CLEANUP_RETRY_DELAYS_MS.length + 1,
          retained: true,
          errorCode: 'EPERM',
        }),
      });
      try {
        expect(await runSupervisor([], runtime)).toBe(childCode);
        expect(published).not.toBeNull();
        expect(existsSync(published!.exactRoot)).toBe(true);
        expect(existsSync(published!.markerPath)).toBe(true);
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toStartWith(CLEANUP_RECORD_PREFIX);
        expect(stderr[0]).toContain('"retained":true');
      } finally {
        if (published) await removeOwnedRun({ kind: 'marked', run: published });
      }
    }
  });

  test('structured reporting failures never replace child, infrastructure, or signal-close results', async () => {
    for (const childCode of [0, 29]) {
      let published: PublishedRun | null = null;
      const runtime = testRuntime([], {
        publishMarker(run) {
          published = publishRunMarker(run);
          return published;
        },
        spawnChild: () => fakeChild(childCode),
        cleanupMarked: async () => ({
          ok: false,
          attempts: 1,
          retained: true,
          errorCode: 'EPERM',
        }),
        writeStderr() {
          throw new Error('stderr unavailable');
        },
      });
      try {
        expect(await runSupervisor([], runtime)).toBe(childCode);
        expect(published).not.toBeNull();
        expect(existsSync(published!.exactRoot)).toBe(true);
      } finally {
        if (published) await removeOwnedRun({ kind: 'marked', run: published });
      }
    }

    const preChildRuntime = testRuntime([], {
      writeStderr() {
        throw new Error('stderr unavailable');
      },
    });
    expect(await runSupervisor(['--preload=unsafe.ts'], preChildRuntime))
      .toBe(INFRASTRUCTURE_EXIT_CODE);

    let closeRun: OwnedRunRoot | null = null;
    const closeRuntime = testRuntime([], {
      createRun(callback) {
        closeRun = createOwnedRunRoot(callback);
        return closeRun;
      },
      spawnChild: () => fakeChild(31),
      writeStderr() {
        throw new Error('stderr unavailable');
      },
      createSignalForwarder: () => ({
        attach() {},
        requestedSignal: () => null,
        close() { throw new Error('signal close failed'); },
      }),
    });
    expect(await runSupervisor([], closeRuntime)).toBe(31);
    expect(closeRun).not.toBeNull();
    expect(existsSync(closeRun!.exactRoot)).toBe(false);

    const poisonedCloseStderr: string[] = [];
    const poisonedCloseRuntime = testRuntime(poisonedCloseStderr, {
      spawnChild: () => fakeChild(29),
      createSignalForwarder: () => ({
        attach() {},
        requestedSignal: () => null,
        close() { throw thrownValueWithThrowingCodeGetter(); },
      }),
    });
    expect(await runSupervisor([], poisonedCloseRuntime)).toBe(29);
    expect(poisonedCloseStderr).toHaveLength(1);
    expect(poisonedCloseStderr[0]).toContain('"stage":"signal_handlers_close"');
    expect(poisonedCloseStderr[0]).toContain('"errorCode":"unknown_error"');
  });

  test('AT-06a rejects malformed and isolation-replacing arguments before creating a root', async () => {
    const safe = [
      SUPERVISED_FIXTURE,
      '-t',
      'focused',
      '--timeout=123',
      '--retry',
      '2',
      '--bail=2',
      '--changed=HEAD~1',
    ];
    expect(validateForwardedTestArguments(safe)).toEqual(safe);
    const unsafe = [
      ['--preload', 'x.ts'], ['--preload=x.ts'], ['-r', 'x.ts'], ['-r=x.ts'],
      ['--require', 'x.ts'], ['--require=x.ts'], ['--import', 'x.ts'], ['--import=x.ts'],
      ['--env-file', 'x'], ['--env-file=x'], ['--cwd', '..'], ['--cwd=..'],
      ['--config', 'x.toml'], ['--config=x.toml'], ['-c', 'x.toml'], ['-c=x.toml'],
      ['--tsconfig-override=x.json'], ['--define', 'process.env.X=1'], ['-d', 'X=1'],
      ['--parallel=2'], ['--test-worker'], ['--'], ['--timeout='], ['-t'],
      ['../outside.test.ts'], ['C:\\outside.test.ts'],
    ];
    for (const arguments_ of unsafe) {
      expect(() => validateForwardedTestArguments(arguments_)).toThrow();
    }

    const selectorProject = join(getCurrentIsolationRoot(), `selector-project-${randomUUID()}`);
    const selectorExternal = join(getCurrentIsolationRoot(), `selector-external-${randomUUID()}`);
    const selectorDirectory = join(selectorProject, 'tests');
    const selectorJunction = join(selectorDirectory, 'redirect');
    mkdirSync(selectorDirectory, { recursive: true });
    mkdirSync(selectorExternal);
    try {
      symlinkSync(selectorExternal, selectorJunction, 'junction');
      expect(() => validateSelectorTopology('tests/redirect/probe.test.ts', selectorProject))
        .toThrow(/symbolic\/reparse|redirected/);
      expect(() => validateSelectorTopology('tests/not-created/**/*.test.ts', selectorProject))
        .not.toThrow();
    } finally {
      if (existsSync(selectorJunction)) unlinkSync(selectorJunction);
      rmSync(selectorProject, { recursive: true, force: true });
      rmSync(selectorExternal, { recursive: true, force: true });
    }

    let createCalls = 0;
    const stderr: string[] = [];
    const runtime = testRuntime(stderr, {
      createRun() {
        createCalls += 1;
        throw new Error('must not be called');
      },
    });
    expect(await runSupervisor(['--preload=unsafe.ts'], runtime)).toBe(INFRASTRUCTURE_EXIT_CODE);
    expect(createCalls).toBe(0);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toStartWith(INFRASTRUCTURE_RECORD_PREFIX);
    expect(stderr[0]).toContain('"stage":"arguments"');

    const layout = exactFixtureLayout('cp064-at06a-package');
    const namespace = getRunNamespace(realpathSync.native(layout.temp));
    try {
      const rejected = await collect(spawnPackage(
        ['--preload=unsafe.ts'],
        isolatedEnvironment(layout),
      ));
      expect(rejected.code).toBe(INFRASTRUCTURE_EXIT_CODE);
      expect(rejected.stderr).toContain('"stage":"arguments"');
      expect(existsSync(namespace)).toBe(false);
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  test('AT-06b marker-publication and child-spawn failures receive exact cleanup dispositions', async () => {
    const markerStderr: string[] = [];
    let markerRoot: OwnedRunRoot | null = null;
    const markerRuntime = testRuntime(markerStderr, {
      createRun(callback) {
        markerRoot = createOwnedRunRoot(callback);
        return markerRoot;
      },
      publishMarker() {
        writeFileSync(join(markerRoot!.exactRoot, '.sams-test-run.json'), 'partial marker', 'utf8');
        throw errno('EIO');
      },
    });
    expect(await runSupervisor([], markerRuntime)).toBe(INFRASTRUCTURE_EXIT_CODE);
    expect(markerRoot).not.toBeNull();
    expect(existsSync(markerRoot!.exactRoot)).toBe(false);
    expect(markerStderr.join('')).toContain('"stage":"marker_publication"');

    const spawnStderr: string[] = [];
    let spawnRoot: PublishedRun | null = null;
    const spawnRuntime = testRuntime(spawnStderr, {
      publishMarker(run) {
        spawnRoot = publishRunMarker(run);
        return spawnRoot;
      },
      spawnChild() {
        throw errno('ENOENT');
      },
    });
    expect(await runSupervisor([], spawnRuntime)).toBe(INFRASTRUCTURE_EXIT_CODE);
    expect(spawnRoot).not.toBeNull();
    expect(existsSync(spawnRoot!.exactRoot)).toBe(false);
    expect(spawnStderr.join('')).toContain('"stage":"child_spawn"');
  });

  test('AT-07 descriptor, marker, containment, and reparse drift fail closed', async () => {
    expect(() => validateSupervisorDescriptor(undefined)).toThrow(/use `bun run test`/);

    const mismatched = publishRunMarker(createOwnedRunRoot(undefined, process.pid));
    try {
      const serialized = serializeDescriptor(mismatched.descriptor);
      expect(() => parseDescriptor(JSON.stringify({
        ...JSON.parse(serialized),
        unexpected: true,
      }))).toThrow(/unknown or missing fields/);
      expect(() => validateSupervisorDescriptor(serialized, process.pid + 1, mismatched.systemTemp))
        .toThrow(/direct parent/);
      const validated = validateSupervisorDescriptor(
        serialized,
        process.pid,
        mismatched.systemTemp,
      );
      expect(validated.exactRoot).toBe(mismatched.exactRoot);
      expect(await removeOwnedRun({
        kind: 'markerless',
        run: validated as unknown as OwnedRunRoot,
      })).toEqual({ ok: false, attempts: 0, retained: true, errorCode: 'custody_missing' });
      expect(existsSync(mismatched.exactRoot)).toBe(true);
      writeFileSync(mismatched.markerPath, '{}\n', 'utf8');
      expect(() => validateSupervisorDescriptor(
        serializeDescriptor(mismatched.descriptor),
        process.pid,
        mismatched.systemTemp,
      )).toThrow(/marker/i);
      const result = await removeOwnedRun({ kind: 'marked', run: mismatched });
      expect(result.ok).toBe(false);
      expect(result.attempts).toBe(0);
      expect(existsSync(mismatched.exactRoot)).toBe(true);
    } finally {
      rmSync(mismatched.exactRoot, { recursive: true, force: true });
    }

    const markerReplacement = publishRunMarker(createOwnedRunRoot());
    try {
      const markerBytes = readFileSync(markerReplacement.markerPath, 'utf8');
      unlinkSync(markerReplacement.markerPath);
      writeFileSync(markerReplacement.markerPath, markerBytes, 'utf8');
      const result = await removeOwnedRun({ kind: 'marked', run: markerReplacement });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('marker_identity_changed');
      expect(existsSync(markerReplacement.exactRoot)).toBe(true);
    } finally {
      rmSync(markerReplacement.exactRoot, { recursive: true, force: true });
    }

    const rootReplacement = publishRunMarker(createOwnedRunRoot());
    try {
      const markerBytes = readFileSync(rootReplacement.markerPath, 'utf8');
      rmSync(rootReplacement.exactRoot, { recursive: true, force: true });
      mkdirSync(rootReplacement.exactRoot);
      writeFileSync(rootReplacement.markerPath, markerBytes, 'utf8');
      const result = await removeOwnedRun({ kind: 'marked', run: rootReplacement });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('root_identity_changed');
      expect(existsSync(rootReplacement.exactRoot)).toBe(true);
    } finally {
      rmSync(rootReplacement.exactRoot, { recursive: true, force: true });
    }

    const redirected = publishRunMarker(createOwnedRunRoot());
    const external = join(getCurrentIsolationRoot(), `cp064-at07-external-${randomUUID()}`);
    const sentinel = join(external, 'sentinel.txt');
    mkdirSync(external);
    writeFileSync(sentinel, 'outside exact root', 'utf8');
    try {
      rmSync(redirected.exactRoot, { recursive: true, force: true });
      symlinkSync(external, redirected.exactRoot, 'junction');
      const result = await removeOwnedRun({ kind: 'marked', run: redirected });
      expect(result.ok).toBe(false);
      expect(readFileSync(sentinel, 'utf8')).toBe('outside exact root');
    } finally {
      if (existsSync(redirected.exactRoot)) unlinkSync(redirected.exactRoot);
      rmSync(external, { recursive: true, force: true });
    }
  });

  test('AT-08 bounded exact-root retry handles transient locks and retains on exhaustion', async () => {
    expect(CLEANUP_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0))
      .toBeLessThanOrEqual(CLEANUP_RETRY_BUDGET_MS);

    const transient = publishRunMarker(createOwnedRunRoot());
    let transientAttempts = 0;
    const transientSleeps: number[] = [];
    const transientResult = await removeOwnedRun({ kind: 'marked', run: transient }, {
      remove(exactRoot) {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          unlinkSync(transient.markerPath);
          throw errno('EPERM');
        }
        if (transientAttempts === 2) throw errno('EPERM');
        rmSync(exactRoot, { recursive: true, force: true });
      },
      sleep: async delay => { transientSleeps.push(delay); },
      now: () => 0,
    });
    expect(transientResult).toEqual({ ok: true, attempts: 3, retained: false });
    expect(transientSleeps).toEqual(CLEANUP_RETRY_DELAYS_MS.slice(0, 2));

    const persistent = publishRunMarker(createOwnedRunRoot());
    try {
      const persistentResult = await removeOwnedRun({ kind: 'marked', run: persistent }, {
        remove: () => { throw errno('EPERM'); },
        sleep: async () => {},
        now: () => 0,
      });
      expect(persistentResult).toEqual({
        ok: false,
        attempts: CLEANUP_RETRY_DELAYS_MS.length + 1,
        retained: true,
        errorCode: 'EPERM',
      });
      expect(existsSync(persistent.exactRoot)).toBe(true);
      expect(existsSync(persistent.markerPath)).toBe(true);
    } finally {
      await removeOwnedRun({ kind: 'marked', run: persistent });
    }

    const disappeared = publishRunMarker(createOwnedRunRoot());
    let disappearanceRemoveCalls = 0;
    try {
      const disappearanceResult = await removeOwnedRun({ kind: 'marked', run: disappeared }, {
        remove: () => {
          disappearanceRemoveCalls += 1;
          throw errno('EPERM');
        },
        sleep: async () => { unlinkSync(disappeared.markerPath); },
        now: () => 0,
      });
      expect(disappearanceResult).toEqual({
        ok: false,
        attempts: 1,
        retained: true,
        errorCode: 'marker_missing',
      });
      expect(disappearanceRemoveCalls).toBe(1);
      expect(existsSync(disappeared.exactRoot)).toBe(true);
      expect(existsSync(disappeared.markerPath)).toBe(false);
    } finally {
      rmSync(disappeared.exactRoot, { recursive: true, force: true });
    }

    const slowRemoval = publishRunMarker(createOwnedRunRoot());
    let clock = 0;
    let slowRemoveCalls = 0;
    const slowSleeps: number[] = [];
    try {
      const slowResult = await removeOwnedRun({ kind: 'marked', run: slowRemoval }, {
        remove: () => {
          slowRemoveCalls += 1;
          clock = CLEANUP_RETRY_BUDGET_MS + 1;
          throw errno('EPERM');
        },
        sleep: async delay => { slowSleeps.push(delay); },
        now: () => clock,
      });
      expect(slowResult).toEqual({
        ok: false,
        attempts: 1,
        retained: true,
        errorCode: 'EPERM',
      });
      expect(slowRemoveCalls).toBe(1);
      expect(slowSleeps).toEqual([]);
    } finally {
      await removeOwnedRun({ kind: 'marked', run: slowRemoval });
    }

    const sleepOvershoot = publishRunMarker(createOwnedRunRoot());
    let sleepClock = 0;
    let overshootRemoveCalls = 0;
    try {
      const overshootResult = await removeOwnedRun({ kind: 'marked', run: sleepOvershoot }, {
        remove: () => {
          overshootRemoveCalls += 1;
          throw errno('EPERM');
        },
        sleep: async () => { sleepClock = CLEANUP_RETRY_BUDGET_MS + 1; },
        now: () => sleepClock,
      });
      expect(overshootResult).toEqual({
        ok: false,
        attempts: 1,
        retained: true,
        errorCode: 'EPERM',
      });
      expect(overshootRemoveCalls).toBe(1);
    } finally {
      await removeOwnedRun({ kind: 'marked', run: sleepOvershoot });
    }

    const alreadyAbsent = publishRunMarker(createOwnedRunRoot());
    rmSync(alreadyAbsent.exactRoot, { recursive: true, force: true });
    expect(await removeOwnedRun({ kind: 'marked', run: alreadyAbsent }))
      .toEqual({ ok: true, attempts: 0, retained: false });
  });

  test('AT-09 supported SIGINT/SIGTERM mappings and bounded forwarding are deterministic', async () => {
    for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
      const child = Bun.spawn([
        process.execPath,
        '--no-env-file',
        '--eval',
        'console.log("READY"); setInterval(() => {}, 1000)',
      ], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await Bun.sleep(150);
      child.kill(signal);
      const result = await collect(child);
      expect(result.code).toBe(expected);
      expect(result.signal).toBe(signal);
    }

    const listeners = new Map<string, () => void>();
    const unregistered: string[] = [];
    let scheduled: (() => void) | null = null;
    let scheduledDelay = 0;
    const forwarder = createBoundedSignalForwarder(
      (signal, listener) => { listeners.set(signal, listener); },
      signal => { unregistered.push(signal); },
      (callback, milliseconds) => {
        scheduled = callback;
        scheduledDelay = milliseconds;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      () => { scheduled = null; },
    );
    const kills: Array<number | NodeJS.Signals | undefined> = [];
    const child: ChildHandle = {
      pid: 77,
      exited: new Promise(() => {}),
      exitCode: null,
      signalCode: null,
      kill: signal => { kills.push(signal); },
    };
    forwarder.attach(child);
    listeners.get('SIGTERM')!();
    expect(kills).toEqual(['SIGTERM']);
    expect(scheduledDelay).toBe(SIGNAL_GRACE_MS);
    expect(scheduled).not.toBeNull();
    listeners.get('SIGTERM')!();
    expect(kills).toEqual(['SIGTERM', 'SIGKILL']);
    forwarder.close();
    expect([...listeners.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(unregistered.sort()).toEqual(['SIGINT', 'SIGTERM']);
  });

  test('signal registration rollback and staged setup failure remain bounded', async () => {
    const registered: string[] = [];
    const unregistered: string[] = [];
    expect(() => createBoundedSignalForwarder(
      signal => {
        registered.push(signal);
        if (signal === 'SIGTERM') throw new Error('SIGTERM registration failed');
      },
      signal => { unregistered.push(signal); },
    )).toThrow(/SIGTERM registration failed/);
    expect(registered).toEqual(['SIGINT', 'SIGTERM']);
    expect(unregistered).toContain('SIGINT');

    let createCalls = 0;
    const stderr: string[] = [];
    const runtime = testRuntime(stderr, {
      createRun() {
        createCalls += 1;
        throw new Error('must not create a root');
      },
      createSignalForwarder() {
        throw new Error('signal registration failed');
      },
    });
    expect(await runSupervisor([], runtime)).toBe(INFRASTRUCTURE_EXIT_CODE);
    expect(createCalls).toBe(0);
    expect(stderr.join('')).toContain('"stage":"signal_handlers_install"');

    const poisonedSetupStderr: string[] = [];
    const poisonedSetupRuntime = testRuntime(poisonedSetupStderr, {
      createSignalForwarder() {
        throw thrownValueWithThrowingCodeGetter();
      },
    });
    expect(await runSupervisor([], poisonedSetupRuntime)).toBe(INFRASTRUCTURE_EXIT_CODE);
    expect(poisonedSetupStderr).toHaveLength(1);
    expect(poisonedSetupStderr[0]).toContain('"stage":"signal_handlers_install"');
    expect(poisonedSetupStderr[0]).toContain('"errorCode":"unknown_error"');
  });

  test('AT-09 real package-owned supervisor SIGTERM maps result and removes the reaped child root', async () => {
    const layout = exactFixtureLayout('cp064-at09-package-signal');
    const supervisorProcess = Bun.spawn([
      process.execPath,
      '--no-env-file',
      'tests/isolation/supervisor.ts',
      SIGNAL_FIXTURE,
    ], {
      cwd: ROOT,
      env: isolatedEnvironment(layout, { SAMS_TEST_SIGNAL_FIXTURE: '1' }),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      ipc() {},
    });
    const stdoutMonitor = monitorJsonLine<{
      root: string;
      marker: string;
      markerPresent: boolean;
      childPid: number;
      supervisorPid: number;
    }>(supervisorProcess.stdout, 'SAMS_TEST_SIGNAL_READY ');
    const stderrPromise = new Response(supervisorProcess.stderr).text();
    let ready: Awaited<typeof stdoutMonitor.ready> | null = null;
    let disposed = false;
    try {
      ready = await Promise.race([
        stdoutMonitor.ready,
        Bun.sleep(10_000).then(() => { throw new Error('signal fixture readiness timeout'); }),
      ]);
      expect(ready.markerPresent).toBe(true);
      expect(existsSync(ready.root)).toBe(true);
      expect(ready.supervisorPid).toBeGreaterThan(0);
      expect(ready.childPid).toBeGreaterThan(0);
      expect(ready.supervisorPid).toBe(supervisorProcess.pid);

      // Windows Bun externally terminates rather than delivering catchable
      // SIGTERM. This controlled IPC asks the actual supervisor process to emit
      // its registered SIGTERM event; it does not establish native Ctrl+C,
      // Ctrl+Break, external Windows SIGTERM, or group propagation.
      supervisorProcess.send(SUPERVISOR_TEST_SIGNAL_MESSAGE);
      const terminal = await Promise.race([
        supervisorProcess.exited.then(code => ({ code })),
        Bun.sleep(10_000).then(() => null),
      ]);
      if (!terminal) throw new Error('package-owned supervisor termination timeout');
      const [stdout, stderr] = await Promise.all([stdoutMonitor.output, stderrPromise]);
      await supervisorProcess[Symbol.asyncDispose]();
      disposed = true;

      // The composed handler forwards SIGTERM to the exact Bun test child,
      // whose stable Windows mapping is 143; the supervisor preserves it.
      expect(terminal.code, `${stdout}\n${stderr}`).toBe(143);
      expect(stderr).not.toContain(CLEANUP_RECORD_PREFIX);
      expect(stderr).not.toContain(INFRASTRUCTURE_RECORD_PREFIX);
      expect(existsSync(ready.marker)).toBe(false);
      expect(existsSync(ready.root)).toBe(false);
    } finally {
      if (supervisorProcess.exitCode === null && supervisorProcess.signalCode === null) {
        try { supervisorProcess.kill('SIGKILL'); } catch {}
      }
      if (!disposed) {
        await supervisorProcess.exited.catch(() => {});
        await Promise.all([
          stdoutMonitor.output.catch(() => ''),
          stderrPromise.catch(() => ''),
        ]);
        try { await supervisorProcess[Symbol.asyncDispose](); } catch {}
      }
      if (ready && existsSync(ready.root)) {
        rmSync(ready.root, { recursive: true, force: true });
      }
      rmSync(layout.root, { recursive: true, force: true });
    }
  }, 30_000);

  test('AT-10 full command construction is direct and forwards no synthetic selector', async () => {
    const stderr: string[] = [];
    const commands: string[][] = [];
    const runtime = testRuntime(stderr, {
      spawnChild(nextCommand) {
        commands.push([...nextCommand]);
        return fakeChild(0);
      },
    });
    expect(await runSupervisor([], runtime)).toBe(0);
    expect(await runSupervisor([SUPERVISED_FIXTURE, '-t', 'CP064_FOCUSED'], runtime)).toBe(0);
    expect(await runSupervisor([SUPERVISED_FIXTURE, '--timeout=5000'], runtime)).toBe(0);
    expect(await runSupervisor([SUPERVISED_FIXTURE, '--timeout', '7000'], runtime)).toBe(0);
    // CP-stm-092 P8/C5: the declared 30 s timeout is passed when the caller gives none.
    expect(commands).toEqual([
      [process.execPath, '--no-env-file', 'test', `--timeout=${DEFAULT_TEST_TIMEOUT_MS}`],
      [process.execPath, '--no-env-file', 'test', SUPERVISED_FIXTURE, '-t', 'CP064_FOCUSED', `--timeout=${DEFAULT_TEST_TIMEOUT_MS}`],
      [process.execPath, '--no-env-file', 'test', SUPERVISED_FIXTURE, '--timeout=5000'],
      [process.execPath, '--no-env-file', 'test', SUPERVISED_FIXTURE, '--timeout', '7000'],
    ]);
    expect(stderr).toEqual([]);
  });

  test('CP-stm-092 P8/C5 default timeout is 30 s and an explicit --timeout wins', () => {
    expect(DEFAULT_TEST_TIMEOUT_MS).toBe(30_000);
    expect(withDefaultTestTimeout([])).toEqual(['--timeout=30000']);
    expect(withDefaultTestTimeout(['-t', 'x'])).toEqual(['-t', 'x', '--timeout=30000']);
    expect(withDefaultTestTimeout(['--timeout=123'])).toEqual(['--timeout=123']);
    expect(withDefaultTestTimeout(['--timeout', '123'])).toEqual(['--timeout', '123']);
    // A selector or option that merely contains the word is not a timeout.
    expect(withDefaultTestTimeout(['tests/timeout.test.ts'])).toEqual(['tests/timeout.test.ts', '--timeout=30000']);
    expect(withDefaultTestTimeout(['--timeouts'])).toEqual(['--timeouts', '--timeout=30000']);
  });

  test('CP-stm-092 P8/C4 namespace is per-user on POSIX and unchanged on Windows', () => {
    const temp = realpathSync.native(tmpdir());
    expect(getNamespaceParent(temp, 'win32')).toBe(join(temp, 'opencode'));
    expect(getNamespaceParent(temp, 'linux')).toBe(temp);
    expect(getNamespaceParent(temp, 'darwin')).toBe(temp);
    const namespace = getRunNamespace(temp);
    if (process.platform === 'win32') {
      expect(namespace).toBe(join(temp, 'opencode', 'sams-test-runs'));
    } else {
      expect(namespace).toBe(join(temp, `sams-test-runs-${process.getuid!()}`));
    }
    // The live supervised run (its exact root is this process's isolation root) sits in that namespace.
    expect(dirname(getCurrentIsolationRoot())).toBe(getRunNamespace(realpathSync.native(process.env.SAMS_TEST_SYSTEM_TEMP_ROOT!)));
  });

  test('AT-11 supervised os.tmpdir is exactly the canonical isolation temp', () => {
    const layout = getCurrentIsolationLayout();
    expect(realpathSync.native(tmpdir())).toBe(realpathSync.native(layout.temp));
    expect(layout.root).toBe(getCurrentIsolationRoot());
  });

  test('AT-12 later runs do not reclaim prior roots and recursive removal does not follow a junction', async () => {
    const prior = publishRunMarker(createOwnedRunRoot());
    let current: OwnedRunRoot | null = null;
    const stderr: string[] = [];
    const runtime = testRuntime(stderr, {
      createRun(callback) {
        current = createOwnedRunRoot(callback);
        return current;
      },
    });
    try {
      expect(await runSupervisor([], runtime)).toBe(0);
      expect(existsSync(prior.exactRoot)).toBe(true);
      expect(existsSync(prior.markerPath)).toBe(true);
      expect(current).not.toBeNull();
      expect(existsSync(current!.exactRoot)).toBe(false);
    } finally {
      await removeOwnedRun({ kind: 'marked', run: prior });
    }

    const linkedRun = publishRunMarker(createOwnedRunRoot());
    const external = join(getCurrentIsolationRoot(), `cp064-at12-external-${randomUUID()}`);
    const sentinel = join(external, 'sentinel.txt');
    mkdirSync(external);
    writeFileSync(sentinel, 'must survive exact-root removal', 'utf8');
    try {
      symlinkSync(external, join(linkedRun.exactRoot, 'external-junction'), 'junction');
      const result = await removeOwnedRun({ kind: 'marked', run: linkedRun });
      expect(result.ok).toBe(true);
      expect(existsSync(linkedRun.exactRoot)).toBe(false);
      expect(readFileSync(sentinel, 'utf8')).toBe('must survive exact-root removal');
    } finally {
      if (existsSync(linkedRun.exactRoot)) rmSync(linkedRun.exactRoot, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });

  test('AT-13 the preload refuses a launch whose spawn environment lacks the supervised roots', async () => {
    // One XDG root the launcher failed to override: the child inherits it at OS launch, where no later assignment reaches a Worker.
    const inherited = join(getCurrentIsolationRoot(), `cp107-at13-${randomUUID()}`, 'xdg-state');
    let output: Promise<string> = Promise.resolve('');
    const runtime = testRuntime([], {
      spawnChild(command, environment) {
        const child = Bun.spawn([...command], {
          cwd: ROOT, env: { ...environment, XDG_STATE_HOME: inherited }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
        });
        output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(parts => parts.join('\n'));
        return {
          pid: child.pid,
          exited: child.exited,
          get exitCode() { return child.exitCode; },
          get signalCode() { return child.signalCode; },
          kill: signal => child.kill(signal),
          dispose: async () => { await output; await child[Symbol.asyncDispose](); },
        };
      },
    });
    const code = await runSupervisor([SUPERVISED_FIXTURE], runtime);
    const text = await output;
    expect(code, text).not.toBe(0);
    // Only the overridden key is named, so everything else in the real supervisor's environment was confirmed; no test module loaded.
    expect(text).toContain('differs from the supervised layout for: XDG_STATE_HOME;');
    expect(text).not.toContain('SAMS_TEST_PROBE');
    expect(existsSync(inherited)).toBe(false);
  });

  test('AT-14 a Worker sees the roots passed at launch; a late assignment is the case the preload refuses', async () => {
    const real = exactFixtureLayout('cp107-at14-real');
    const inherited = exactFixtureLayout('cp107-at14-inherited');
    const roots = (layout: IsolationLayout) => ({
      XDG_CONFIG_HOME: layout.xdgConfigHome, XDG_STATE_HOME: layout.xdgStateHome,
      XDG_CACHE_HOME: layout.xdgCacheHome, XDG_DATA_HOME: layout.xdgDataHome,
    });
    // Generated into the case's scratch: the whole-tree guard forbids a test file from assigning process.env, and the late
    // assignment is the anti-pattern under test. The Worker starts the way the product starts its reader (global, no env option).
    const view = "Object.fromEntries(['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']"
      + '.map(key => [key, process.env[key] ?? null]))';
    const main = join(real.temp, 'echo-main.mjs');
    writeFileSync(join(real.temp, 'echo-worker.mjs'), `globalThis.addEventListener('message', () => postMessage(${view}), { once: true });\n`);
    writeFileSync(main, [
      'if (process.env.SAMS_TEST_LATE_ROOTS) Object.assign(process.env, JSON.parse(process.env.SAMS_TEST_LATE_ROOTS));',
      "const worker = new Worker(new URL('./echo-worker.mjs', import.meta.url).href, { ref: false });",
      "const deadline = setTimeout(() => { throw new Error('Worker did not return its launch roots'); }, 8_000);",
      `worker.addEventListener('message', event => { clearTimeout(deadline); console.log(JSON.stringify({ main: ${view}, worker: event.data })); }, { once: true });`,
      'worker.postMessage(null);',
    ].join('\n'));
    const echo = async (launch: IsolationLayout, late?: IsolationLayout) => {
      const run = Bun.spawn([process.execPath, '--no-env-file', '--no-install', main], {
        cwd: ROOT, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
        env: isolatedEnvironment(launch, late ? { SAMS_TEST_LATE_ROOTS: JSON.stringify(isolatedEnvironment(late)) } : {}),
      });
      const watchdog = setTimeout(() => run.kill(), 10_000);
      try {
        const [exit, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
        expect(exit, JSON.stringify({ signal: run.signalCode, stderr })).toBe(0);
        return JSON.parse(stdout);
      } finally { clearTimeout(watchdog); }
    };
    expect((await echo(real)).worker).toEqual(roots(real)); // roots passed at launch reach the Worker
    const late = await echo(inherited, real); // launched with the inherited roots, then the real ones assigned
    expect(late.main).toEqual(roots(real)); // the main thread looks isolated
    expect([real.xdgConfigHome, inherited.xdgConfigHome]).toContain(late.worker.XDG_CONFIG_HOME);
    expect(late.worker).toEqual(roots(late.worker.XDG_CONFIG_HOME === real.xdgConfigHome ? real : inherited));
    // Both behaviours have been observed even on the same Bun across launch fixtures. Pin the
    // launch-time invariant above, and use AT-13 to prove that a late-only repair is refused.
  }, 25_000);
});
