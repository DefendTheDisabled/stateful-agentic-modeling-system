import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIsolatedProcessEnvironment, describeIsolationLayout } from './harness.js';
import {
  CLEANUP_RECORD_PREFIX,
  createOwnedRunRoot,
  INFRASTRUCTURE_EXIT_CODE,
  INFRASTRUCTURE_RECORD_PREFIX,
  normalizeInfrastructureError,
  publishRunMarker,
  removeOwnedRun,
  serializeDescriptor,
  structuredLine,
  SUPERVISION_SCHEMA_VERSION,
  SUPERVISOR_DESCRIPTOR_ENV,
  type CleanupResult,
  type OwnedRunRoot,
  type PartialRunRoot,
  type PublishedRun,
} from './supervision.js';

// Process-level SIGINT/SIGTERM handlers only. Native Ctrl+C/Ctrl+Break delivery
// and process-group propagation are not claimed; no SIGBREAK/group machinery
// lives here. On Windows Bun 1.3.14, external process.kill/child.kill SIGTERM
// is uncatchable termination, so the composed regression uses a controlled
// in-process event and makes no native Windows SIGTERM-cleanup claim.
export const SIGNAL_GRACE_MS = 1_500;
export const SUPERVISOR_TEST_SIGNAL_MESSAGE = 'cp064:test:emit-sigterm';

const PROJECT_ROOT = resolve(import.meta.dir, '../..');
const SAFE_BOOLEAN_FLAGS = new Set([
  '--todo',
  '--only',
  '--pass-with-no-tests',
  '--concurrent',
  '--randomize',
  '--dots',
  '--only-failures',
  '--isolate',
]);
const SAFE_REQUIRED_VALUE_FLAGS = new Set([
  '--timeout',
  '--rerun-each',
  '--retry',
  '--seed',
  '--test-name-pattern',
  '--max-concurrency',
  '--path-ignore-patterns',
  '--shard',
]);
const SAFE_OPTIONAL_EQUALS_FLAGS = new Set(['--bail', '--changed']);

export interface ChildHandle {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
  dispose?(): Promise<void>;
}

export interface SignalForwarder {
  attach(child: ChildHandle): void;
  requestedSignal(): 'SIGINT' | 'SIGTERM' | null;
  close(): void;
}

export interface SupervisorRuntime {
  createRun(onRootCreated: (partial: PartialRunRoot) => void): OwnedRunRoot;
  publishMarker(run: OwnedRunRoot): PublishedRun;
  spawnChild(command: readonly string[], environment: NodeJS.ProcessEnv): ChildHandle;
  cleanupMarked(run: PublishedRun): Promise<CleanupResult>;
  cleanupMarkerless(run: OwnedRunRoot): Promise<CleanupResult>;
  writeStderr(line: string): void;
  createSignalForwarder(): SignalForwarder;
}

export class SupervisorArgumentError extends Error {
  readonly code = 'unsafe_test_argument';

  constructor(argument: string, detail: string) {
    super(`Rejected test argument ${JSON.stringify(argument)}: ${detail}`);
    this.name = 'SupervisorArgumentError';
  }
}

function requireValue(arguments_: readonly string[], index: number, flag: string): number {
  const value = arguments_[index + 1];
  if (!value || value.startsWith('-')) {
    throw new SupervisorArgumentError(flag, 'a non-option value is required');
  }
  return index + 1;
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function validateSelectorTopology(selector: string, projectRoot = PROJECT_ROOT): void {
  const lexicalRoot = resolve(projectRoot);
  const canonicalRoot = realpathSync.native(lexicalRoot);
  const resolvedSelector = resolve(lexicalRoot, selector);
  const selectorRelative = relative(lexicalRoot, resolvedSelector);
  if (isAbsolute(selector)
    || selectorRelative === '..'
    || selectorRelative.startsWith(`..${sep}`)
    || isAbsolute(selectorRelative)) {
    throw new SupervisorArgumentError(selector, 'test selectors must remain beneath the SAMS package root');
  }

  let current = lexicalRoot;
  for (const segment of selectorRelative === '' ? [] : selectorRelative.split(sep)) {
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw new SupervisorArgumentError(selector, 'an existing selector prefix could not be inspected');
    }
    if (stat.isSymbolicLink()) {
      throw new SupervisorArgumentError(selector, `selector crosses a symbolic/reparse path: ${current}`);
    }
    const canonical = realpathSync.native(current);
    if (!pathIsWithin(canonicalRoot, canonical)
      || comparablePath(canonical) !== comparablePath(current)) {
      throw new SupervisorArgumentError(selector, `selector prefix is redirected: ${current}`);
    }
  }
}

export function validateForwardedTestArguments(arguments_: readonly string[]): string[] {
  const validated = [...arguments_];
  for (let index = 0; index < validated.length; index += 1) {
    const argument = validated[index]!;
    if (!argument) throw new SupervisorArgumentError(argument, 'empty arguments are not supported');
    if (argument === '--') {
      throw new SupervisorArgumentError(
        argument,
        'the package separator is consumed by `bun run`; nested separators are not supported',
      );
    }
    if (!argument.startsWith('-')) {
      validateSelectorTopology(argument);
      continue;
    }
    if (argument === '-t') {
      index = requireValue(validated, index, argument);
      continue;
    }
    if (SAFE_BOOLEAN_FLAGS.has(argument)) continue;

    const equals = argument.indexOf('=');
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inlineValue = equals === -1 ? null : argument.slice(equals + 1);
    if (SAFE_REQUIRED_VALUE_FLAGS.has(flag)) {
      if (inlineValue !== null) {
        if (!inlineValue) throw new SupervisorArgumentError(argument, 'an inline value is required');
      } else {
        index = requireValue(validated, index, flag);
      }
      continue;
    }
    if (SAFE_OPTIONAL_EQUALS_FLAGS.has(flag)) {
      if (inlineValue === '') throw new SupervisorArgumentError(argument, 'an inline value must not be empty');
      if (inlineValue === null && validated[index + 1] && !validated[index + 1]!.startsWith('-')) {
        throw new SupervisorArgumentError(
          argument,
          'use the unvalued form or `--flag=value` to avoid selector ambiguity',
        );
      }
      continue;
    }
    throw new SupervisorArgumentError(
      argument,
      'only focused Bun test selectors and non-isolation-replacing test options are accepted',
    );
  }
  return validated;
}

/**
 * The per-test timeout the suite declares (`bunfig.toml` `[test] timeout`).
 * Bun 1.3.14 does not honour that bunfig key, so the effective limit was
 * Bun's 5 s default (CP-stm-092 P8/C5, measured). The supervisor therefore
 * passes it on the command line; an explicit `--timeout` from the caller wins.
 */
export const DEFAULT_TEST_TIMEOUT_MS = 30_000;

export function withDefaultTestTimeout(arguments_: readonly string[]): string[] {
  const hasTimeout = arguments_.some(argument => argument === '--timeout' || argument.startsWith('--timeout='));
  return hasTimeout ? [...arguments_] : [...arguments_, `--timeout=${DEFAULT_TEST_TIMEOUT_MS}`];
}

function signalExitCode(signal: 'SIGINT' | 'SIGTERM'): number {
  return signal === 'SIGINT' ? 130 : 143;
}

export function createBoundedSignalForwarder(
  register: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => void = (signal, listener) => process.on(signal, listener),
  unregister: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => void = (signal, listener) => process.off(signal, listener),
  schedule: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout> = setTimeout,
  cancel: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout,
): SignalForwarder {
  let child: ChildHandle | null = null;
  let firstSignal: 'SIGINT' | 'SIGTERM' | null = null;
  let escalationTimer: ReturnType<typeof setTimeout> | null = null;

  const forward = (signal: 'SIGINT' | 'SIGTERM') => {
    if (!firstSignal) firstSignal = signal;
    if (!child) return;
    if (escalationTimer) {
      cancel(escalationTimer);
      escalationTimer = null;
      try { child.kill('SIGKILL'); } catch {}
      return;
    }
    try { child.kill(signal); } catch {}
    escalationTimer = schedule(() => {
      escalationTimer = null;
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, SIGNAL_GRACE_MS);
  };
  const onInterrupt = () => forward('SIGINT');
  const onTerminate = () => forward('SIGTERM');
  try {
    register('SIGINT', onInterrupt);
    register('SIGTERM', onTerminate);
  } catch (error) {
    // Registration APIs can fail after a partial side effect. Remove both
    // exact handlers best-effort before propagating the setup failure.
    try { unregister('SIGTERM', onTerminate); } catch {}
    try { unregister('SIGINT', onInterrupt); } catch {}
    throw error;
  }

  return {
    attach(nextChild) {
      child = nextChild;
      if (firstSignal) forward(firstSignal);
    },
    requestedSignal: () => firstSignal,
    close() {
      unregister('SIGINT', onInterrupt);
      unregister('SIGTERM', onTerminate);
      if (escalationTimer) cancel(escalationTimer);
      escalationTimer = null;
      child = null;
    },
  };
}

function buildSupervisorChildEnvironment(run: OwnedRunRoot): NodeJS.ProcessEnv {
  const isolated = buildIsolatedProcessEnvironment(describeIsolationLayout(run.exactRoot));
  if (process.env.SAMS_TEST_SIGNAL_FIXTURE !== '1' || typeof process.send !== 'function') {
    delete isolated.SAMS_TEST_SIGNAL_FIXTURE;
  }
  return {
    ...isolated,
    [SUPERVISOR_DESCRIPTOR_ENV]: serializeDescriptor(run.descriptor),
    SAMS_TEST_SYSTEM_TEMP_ROOT: run.systemTemp,
  };
}

function productionRuntime(): SupervisorRuntime {
  return {
    createRun: callback => createOwnedRunRoot(callback),
    publishMarker: publishRunMarker,
    spawnChild(command, environment) {
      const child = Bun.spawn([...command], {
        cwd: PROJECT_ROOT,
        env: environment,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false,
      });
      return {
        pid: child.pid,
        exited: child.exited,
        get exitCode() { return child.exitCode; },
        get signalCode() { return child.signalCode; },
        kill: signal => child.kill(signal),
        dispose: async () => { await child[Symbol.asyncDispose](); },
      };
    },
    cleanupMarked: run => removeOwnedRun({ kind: 'marked', run }),
    cleanupMarkerless: run => removeOwnedRun({ kind: 'markerless', run }),
    writeStderr: line => { process.stderr.write(line); },
    createSignalForwarder: () => createBoundedSignalForwarder(),
  };
}

export function writeStderrRecordNoThrow(
  write: (line: string) => void,
  buildLine: () => string,
): void {
  try { write(buildLine()); } catch {}
}

function emitInfrastructureFailure(
  runtime: SupervisorRuntime,
  stage: string,
  error: unknown,
  run: OwnedRunRoot | null,
  partial: PartialRunRoot | null,
): void {
  writeStderrRecordNoThrow(line => runtime.writeStderr(line), () => structuredLine(INFRASTRUCTURE_RECORD_PREFIX, {
    schemaVersion: SUPERVISION_SCHEMA_VERSION,
    stage,
    ...(run ? { runId: run.descriptor.runId, root: run.exactRoot } : partial ? { root: partial.exactRoot } : {}),
    errorCode: normalizeInfrastructureError(error),
  }));
}

function emitCleanupFailure(runtime: SupervisorRuntime, run: OwnedRunRoot, result: CleanupResult): void {
  writeStderrRecordNoThrow(line => runtime.writeStderr(line), () => structuredLine(CLEANUP_RECORD_PREFIX, {
    schemaVersion: SUPERVISION_SCHEMA_VERSION,
    runId: run.descriptor.runId,
    root: run.exactRoot,
    errorCode: result.errorCode ?? 'cleanup_failed',
    attempts: result.attempts,
    retained: result.retained,
  }));
}

export async function runSupervisor(
  forwardedArguments: readonly string[],
  runtime: SupervisorRuntime = productionRuntime(),
): Promise<number> {
  let stage = 'signal_handlers_install';
  let partial: PartialRunRoot | null = null;
  let run: OwnedRunRoot | null = null;
  let published: PublishedRun | null = null;
  let child: ChildHandle | null = null;
  let result = INFRASTRUCTURE_EXIT_CODE;
  let signals: SignalForwarder | null = null;

  try {
    const activeSignals = runtime.createSignalForwarder();
    signals = activeSignals;
    stage = 'arguments';
    const validatedArguments = validateForwardedTestArguments(forwardedArguments);
    stage = 'root_creation';
    run = runtime.createRun(created => { partial = created; });
    partial = run;
    stage = 'marker_publication';
    published = runtime.publishMarker(run);

    const pendingSignal = activeSignals.requestedSignal();
    if (pendingSignal) {
      result = signalExitCode(pendingSignal);
      return result;
    }

    stage = 'child_spawn';
    const command = [process.execPath, '--no-env-file', 'test', ...withDefaultTestTimeout(validatedArguments)];
    child = runtime.spawnChild(command, buildSupervisorChildEnvironment(run));
    activeSignals.attach(child);
    stage = 'child_execution';
    // Preserve the exact test-runner result; the supervisor never rewrites a
    // numeric child result or Bun's stable signal mapping.
    result = await child.exited;
    stage = 'child_handle_close';
    if (child.dispose) await child.dispose();
    return result;
  } catch (error) {
    emitInfrastructureFailure(runtime, stage, error, run, partial);
    return result;
  } finally {
    if (signals) {
      try {
        signals.close();
      } catch (error) {
        emitInfrastructureFailure(runtime, 'signal_handlers_close', error, run, partial);
      }
    }
    if (run) {
      let cleanup: CleanupResult;
      try {
        cleanup = published
          ? await runtime.cleanupMarked(published)
          : await runtime.cleanupMarkerless(run);
      } catch (error) {
        cleanup = {
          ok: false,
          attempts: 0,
          retained: true,
          errorCode: normalizeInfrastructureError(error),
        };
      }
      if (!cleanup.ok) emitCleanupFailure(runtime, run, cleanup);
    } else if (partial) {
      const retainedPartial = partial;
      writeStderrRecordNoThrow(line => runtime.writeStderr(line), () => structuredLine(CLEANUP_RECORD_PREFIX, {
        schemaVersion: SUPERVISION_SCHEMA_VERSION,
        root: retainedPartial.exactRoot,
        errorCode: 'root_identity_unavailable',
        attempts: 0,
        retained: true,
      }));
    }
  }
}

function assertSupportedMainInvocation(): void {
  const cwd = realpathSync.native(process.cwd());
  const projectRoot = realpathSync.native(PROJECT_ROOT);
  if (cwd !== projectRoot) {
    throw new Error('SAMS test supervisor must run from the SAMS package root');
  }
  if (process.execArgv.length !== 1 || process.execArgv[0] !== '--no-env-file') {
    throw new Error('SAMS test supervisor requires the package-owned `--no-env-file` invocation');
  }
  const invokedModule = realpathSync.native(resolve(process.argv[1] ?? ''));
  const currentModule = realpathSync.native(fileURLToPath(import.meta.url));
  if (invokedModule !== currentModule) {
    throw new Error('SAMS test supervisor entrypoint does not match the package-owned script');
  }
}

function installControlledSignalFixtureTrigger(): () => void {
  if (process.env.SAMS_TEST_SIGNAL_FIXTURE !== '1' || typeof process.send !== 'function') {
    return () => {};
  }
  const onMessage = (message: unknown) => {
    if (message === SUPERVISOR_TEST_SIGNAL_MESSAGE) process.emit('SIGTERM');
  };
  process.on('message', onMessage);
  return () => { process.off('message', onMessage); };
}

if (import.meta.main) {
  let exitCode = INFRASTRUCTURE_EXIT_CODE;
  let removeControlledSignalTrigger = () => {};
  try {
    assertSupportedMainInvocation();
    removeControlledSignalTrigger = installControlledSignalFixtureTrigger();
    exitCode = await runSupervisor(process.argv.slice(2));
  } catch (error) {
    writeStderrRecordNoThrow(line => { process.stderr.write(line); }, () => structuredLine(INFRASTRUCTURE_RECORD_PREFIX, {
      schemaVersion: SUPERVISION_SCHEMA_VERSION,
      stage: 'supervisor_invocation',
      errorCode: normalizeInfrastructureError(error),
    }));
  } finally {
    removeControlledSignalTrigger();
  }
  process.exitCode = exitCode;
}
