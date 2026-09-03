/**
 * CP-063 Stage A — how a client re-invokes Bun to start a supervisor, and a supervisor to
 * start a worker.
 *
 * Authored: Partner-Opus 2026-09-01 (CP-063 Rev 31, Stage-A ordering step 2).
 * Frozen by: CP-063 §4.8 (step 4), §4.11.1a.
 *
 * §7.2a created this module because launch was an **unowned responsibility** through
 * Rev 27 — the choreography assumed a process would appear without saying who formed the
 * command line, chose the working directory, or decided what environment crossed.
 *
 * ## Three things this module exists to get right
 *
 * 1. **`process.execPath` is NOT assumed correct.** OpenCode launches via
 *    `bun x bun@1.3.14`, so the running interpreter may not be the one a naive re-invoke
 *    would pick. The resolved path is **validated before use** and the resolution is
 *    reported, so a wrong interpreter is a typed refusal rather than a mysterious child.
 * 2. **Windows needs a fully-formed command line, not an argv array.** `CreateProcessW`
 *    takes one string, and the quoting rules are unforgiving — see {@link quoteWin32Argument}.
 *    `Bun.spawn` is not an option here at all: it cannot pass creation flags and
 *    **silently ignores** them (§4.11.1), so custody spawning goes through `CreateProcessW`.
 * 3. **The environment is an allowlist, never an inheritance.** §4.8 step 4 requires a
 *    fixed safe working directory, `.env` auto-loading disabled, a minimal allowlist, no
 *    request content in argv or environment, and an explicit model-cache root.
 *
 * ## DERIVED, not transcribed — the allowlist itself
 *
 * §4.8 step 4 requires "a minimal environment allowlist" **without enumerating its keys**.
 * {@link MINIMAL_ENVIRONMENT_ALLOWLIST} is therefore *derived* here, and each entry carries
 * the reason it is present so a reviewer can challenge the set rather than inherit it.
 * Two entries are worth attention because they bear on F1's "same stack" condition:
 * `XDG_CACHE_HOME` (the explicit artifact root the provider's own resolution reads) and
 * `NUMBER_OF_PROCESSORS` (which ORT's default thread count derives from — relevant
 * precisely because Stage A does *not* pin `intraOpNumThreads`; see the Rev 31 deviation).
 */

import { existsSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/* ------------------------------------------------------------------------- */
/* Environment                                                                */
/* ------------------------------------------------------------------------- */

/**
 * The minimal set of environment variables permitted to cross into a broker process.
 *
 * **Derived (see the module note), not enumerated by the CP.** Each entry states why it
 * is here; anything absent from this list does not cross, including every variable that
 * could carry project, request, or credential material.
 */
export const MINIMAL_ENVIRONMENT_ALLOWLIST: ReadonlyArray<{ key: string; why: string }> = [
  { key: 'SystemRoot', why: 'Windows requires it for system DLL resolution; omitting it breaks process start.' },
  { key: 'windir', why: 'Legacy companion to SystemRoot; some system components still read it.' },
  { key: 'LOCALAPPDATA', why: 'Keeps the provider cache-resolution fallback chain well-defined even though XDG_CACHE_HOME is set explicitly.' },
  { key: 'XDG_CACHE_HOME', why: 'THE explicit model-cache/artifact root required by §4.8 step 4. The provider resolves cacheBase from it.' },
  { key: 'NUMBER_OF_PROCESSORS', why: "ORT's default intra-op thread count derives from it. Load-bearing because Stage A does not pin intraOpNumThreads (Rev 31 deviation), so both sides must at least see the same machine." },
  { key: 'PATHEXT', why: 'Windows process creation consults it; a missing value produces surprising resolution behaviour.' },
];

/** Explicitly NOT inherited, recorded so the exclusions are reviewable rather than implicit. */
export const DELIBERATELY_EXCLUDED_ENVIRONMENT: ReadonlyArray<{ key: string; why: string }> = [
  { key: 'PATH', why: 'The interpreter is invoked fully qualified, so PATH is unnecessary; inheriting it would import arbitrary operator state into a custody-critical process.' },
  { key: 'USERNAME / USERDOMAIN / COMPUTERNAME', why: 'Identity material with no operational need; §4.1 keeps diagnostics content-free.' },
  { key: 'TEMP / TMP', why: 'A broker process must not inherit an ambient temp root; where scratch is needed it is given an explicit path.' },
  { key: 'NODE_OPTIONS / BUN_* ', why: 'Would let ambient operator configuration change the runtime under a process whose whole purpose is a reproducible stack.' },
];

/**
 * Build the allowlisted environment.
 *
 * `overrides` supplies values the caller fixes explicitly (notably `XDG_CACHE_HOME`), and
 * they take precedence over the inherited value for the same key.
 *
 * ## An override is a *value* the caller fixes, never a *key* it adds
 *
 * Until pass 16C the override loop copied every key it was given, so this helper did not
 * enforce the very list above: the audit's G-2 row records that *"`buildAllowlistedEnvironment`
 * blindly copies arbitrary override keys, so the helper itself does not enforce six."* The
 * module note one screen up states the contract the loop contradicted — *"anything absent
 * from this list does not cross, including every variable that could carry project, request,
 * or credential material."* Today's only caller passes `XDG_CACHE_HOME`, which is on the
 * list, so this changes no current behaviour; what it changes is that the six-key property
 * belongs to **this function** rather than to one call site's argument list, which is what a
 * later caller (Stage B, Phase D) would otherwise silently widen.
 *
 * **A throw rather than a typed refusal, and rather than a silent drop.** Silently dropping
 * an unknown override hides a wiring error at exactly the layer whose job is to be
 * reviewable. A typed refusal would need a result type this function does not have and its
 * seven call-site-free consumers do not want. The condition is a programming error — the key
 * set is fixed at authoring time, never at runtime — so it is unreachable in production and
 * fires on the first test run of any change that introduces it.
 */
export function buildAllowlistedEnvironment(
  overrides: Readonly<Record<string, string>> = {},
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key } of MINIMAL_ENVIRONMENT_ALLOWLIST) {
    const v = source[key];
    if (typeof v === 'string' && v.length > 0) out[key] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (!MINIMAL_ENVIRONMENT_ALLOWLIST.some((entry) => entry.key === k)) {
      throw new Error(`environment override '${k}' is not on the broker allowlist`);
    }
    out[k] = v;
  }
  return out;
}

/**
 * Encode an environment block for `CreateProcessW` with `CREATE_UNICODE_ENVIRONMENT`:
 * UTF-16LE `KEY=VALUE\0` pairs terminated by an extra `\0`.
 *
 * Keys are sorted case-insensitively — the documented Windows convention, and it makes the
 * block byte-reproducible, which matters for evidence.
 */
export function encodeEnvironmentBlock(env: Readonly<Record<string, string>>): Buffer {
  const entries = Object.entries(env)
    .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map(([k, v]) => `${k}=${v}`);
  const text = entries.length === 0 ? '\0' : `${entries.join('\0')}\0`;
  return Buffer.from(`${text}\0`, 'utf16le');
}

/* ------------------------------------------------------------------------- */
/* Command line                                                               */
/* ------------------------------------------------------------------------- */

/**
 * Quote one argument for a `CreateProcessW` command line, per the `CommandLineToArgvW`
 * rules the child will parse it back with.
 *
 * The subtle rule, and the one a naive implementation gets wrong: **backslashes are only
 * special immediately before a quote.** A run of *n* backslashes followed by a quote must
 * become *2n+1* backslashes plus the quote; a run at the very end of a quoted argument
 * must be doubled, or it would escape the closing quote and swallow the next argument.
 */
export function quoteWin32Argument(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let pendingBackslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      pendingBackslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(pendingBackslashes * 2 + 1) + '"';
      pendingBackslashes = 0;
      continue;
    }
    out += '\\'.repeat(pendingBackslashes) + ch;
    pendingBackslashes = 0;
  }
  out += '\\'.repeat(pendingBackslashes * 2) + '"';
  return out;
}

export function buildCommandLine(executable: string, args: readonly string[]): string {
  return [executable, ...args].map(quoteWin32Argument).join(' ');
}

/* ------------------------------------------------------------------------- */
/* Interpreter resolution                                                     */
/* ------------------------------------------------------------------------- */

export type InterpreterResolution =
  | { readonly ok: true; readonly path: string; readonly source: 'explicit' | 'execPath' }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolve and **validate** the Bun interpreter.
 *
 * §7.2a is explicit that `process.execPath` is not assumed correct, because OpenCode
 * launches through `bun x bun@1.3.14`. This therefore prefers an explicitly configured
 * path and, either way, validates that the result exists and is a file before it is used.
 * A failed validation is a typed refusal — the alternative is a `CreateProcessW` failure
 * whose cause is invisible at the call site.
 */
export function resolveInterpreter(explicitPath?: string): InterpreterResolution {
  const candidate = explicitPath ?? process.execPath;
  const source: 'explicit' | 'execPath' = explicitPath ? 'explicit' : 'execPath';
  if (!candidate) return { ok: false, reason: 'no interpreter path available' };
  if (!isAbsolute(candidate)) return { ok: false, reason: 'interpreter path is not absolute' };
  if (!existsSync(candidate)) return { ok: false, reason: 'interpreter path does not exist' };
  try {
    if (!statSync(candidate).isFile()) return { ok: false, reason: 'interpreter path is not a file' };
  } catch {
    return { ok: false, reason: 'interpreter path could not be inspected' };
  }
  return { ok: true, path: candidate, source };
}

/* ------------------------------------------------------------------------- */
/* Working directory                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Verify the fixed safe working directory.
 *
 * **This is also the `.env` mitigation, and the reasoning is worth stating rather than
 * assuming.** Bun auto-loads `.env` from the current working directory, so a directory
 * we create and control — containing no `.env` — is what makes that auto-load a no-op.
 *
 * The honest limit: this establishes that *this* directory holds no dotenv file. It is
 * not a proof about Bun's whole discovery algorithm, which is why the property is
 * asserted by test rather than assumed here.
 */
export function verifySafeWorkingDirectory(dir: string): { ok: boolean; reason?: string; dotenvFound?: string[] } {
  if (!existsSync(dir)) return { ok: false, reason: 'working directory does not exist' };
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { ok: false, reason: 'working directory could not be read' };
  }
  const dotenvFound = entries.filter((e) => e === '.env' || e.startsWith('.env.'));
  if (dotenvFound.length > 0) return { ok: false, reason: 'dotenv file present in working directory', dotenvFound };
  return { ok: true, dotenvFound: [] };
}

/**
 * Create the fixed safe working directory, then **verify what was created**.
 *
 * ## Why this exists at all — a gap composition found
 *
 * §4.8 step 4 requires a fixed safe working directory, and {@link verifySafeWorkingDirectory}
 * checks one. Through pass 8 **nothing created it.** `buildBrokerLaunchSpec` therefore
 * refused with *"working directory does not exist"* against any cold `R`, which no test
 * noticed because every fixture supplied a directory it had already made itself. The first
 * real auto-start would have hit it. Recorded rather than quietly fixed, because a
 * requirement with a checker and no producer is a specific failure shape: the check looks
 * like coverage.
 *
 * ## Create-then-verify, never create-and-assume
 *
 * `mkdirSync` succeeding says the path exists; it says nothing about what is *in* it. The
 * `.env` check is the whole point of the "safe" in the name — Bun auto-loads `.env` from the
 * working directory, and a directory we create containing none is what makes that auto-load
 * a no-op. So the verification runs on the post-creation state, and an existing directory
 * that already holds a dotenv file is refused rather than adopted.
 *
 * The DACL is inherited, not applied here. §4.3 creates `R` with a protected,
 * inheritance-blocked, current-user-only `OICI` ACE, so a child directory receives the same
 * grant. This function deliberately performs no security operation: doing so would put a
 * second, weaker descriptor authority beside `adapter-win32.ts`'s, and §4.2 item 1 keeps
 * that single.
 */
export function ensureSafeWorkingDirectory(
  runtimeDirectory: string,
): { ok: boolean; path: string; reason?: string } {
  const dir = safeWorkingDirectoryFor(runtimeDirectory);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { ok: false, path: dir, reason: `could not create working directory: ${(error as Error).message}` };
  }
  const verified = verifySafeWorkingDirectory(dir);
  if (!verified.ok) return { ok: false, path: dir, reason: verified.reason };
  return { ok: true, path: dir };
}

/* ------------------------------------------------------------------------- */
/* The launch specification                                                   */
/* ------------------------------------------------------------------------- */

export interface BrokerLaunchSpec {
  readonly commandLine: string;
  /**
   * The same argv this spec joined into {@link commandLine}, **excluding** the interpreter.
   *
   * Both shapes are needed and neither is derivable from the other by a consumer.
   * `CreateProcessW` takes one fully-formed string, so {@link commandLine} is what the Win32
   * custody path renders; `CustodyLaunchRequest` and `Bun.spawn` take an array, so this is
   * what they consume. Exposing the array the spec **already computed** is what stops a
   * second consumer rebuilding it by hand.
   *
   * Added at pass 9 because that duplication had already appeared: `worker-host.ts` built
   * `[interpreter, '--conditions=browser', workerEntry]` itself, hard-coding a flag whose
   * real source is {@link BuildLaunchOptions.conditions}. A change to the default there would
   * silently not reach the worker — the argv would still *work*, while no longer matching the
   * stack the spec describes, which is the failure mode F1's parity conditions are least
   * able to survive.
   */
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly environmentBlock: Buffer;
  readonly interpreter: string;
  readonly interpreterSource: 'explicit' | 'execPath';
}

export interface BuildLaunchOptions {
  /** Absolute path of the module the child runs (supervisor or worker entry). */
  readonly scriptPath: string;
  readonly scriptArgs?: readonly string[];
  readonly workingDirectory: string;
  /** The explicit model-cache/artifact root required by §4.8 step 4. */
  readonly cacheRoot: string;
  readonly interpreterPath?: string;
  /**
   * Module-resolution conditions to replicate the host's.
   *
   * Defaulted to `['browser']` deliberately: OpenCode launches with
   * `--conditions=browser`, and F1 conditions bitwise parity on the stack being preserved
   * **exactly**. Rev 27 measured that this flag does *not* divert `@huggingface/transformers`
   * to a web build — the exports map has `node` and `default` and no `browser` key — so
   * replicating it is cheap insurance rather than a load-bearing requirement. Replicating
   * costs one flag; not replicating rests parity on an inference about resolution.
   */
  readonly conditions?: readonly string[];
}

export type LaunchSpecResult =
  | { readonly ok: true; readonly spec: BrokerLaunchSpec }
  | { readonly ok: false; readonly reason: string };

export function buildBrokerLaunchSpec(options: BuildLaunchOptions): LaunchSpecResult {
  const interpreter = resolveInterpreter(options.interpreterPath);
  if (!interpreter.ok) return { ok: false, reason: `interpreter: ${interpreter.reason}` };

  const cwd = verifySafeWorkingDirectory(options.workingDirectory);
  if (!cwd.ok) return { ok: false, reason: `working directory: ${cwd.reason}` };

  if (!isAbsolute(options.scriptPath) || !existsSync(options.scriptPath)) {
    return { ok: false, reason: 'script path must be absolute and exist' };
  }

  const conditions = options.conditions ?? ['browser'];
  const args = [
    ...conditions.map((c) => `--conditions=${c}`),
    options.scriptPath,
    ...(options.scriptArgs ?? []),
  ];

  const environment = buildAllowlistedEnvironment({ XDG_CACHE_HOME: options.cacheRoot });

  return {
    ok: true,
    spec: {
      commandLine: buildCommandLine(interpreter.path, args),
      arguments: args,
      workingDirectory: options.workingDirectory,
      environment,
      environmentBlock: encodeEnvironmentBlock(environment),
      interpreter: interpreter.path,
      interpreterSource: interpreter.source,
    },
  };
}

/** The runtime-directory subpath used as the fixed safe working directory. */
export const SAFE_WORKING_SUBDIR = 'run';

export function safeWorkingDirectoryFor(runtimeDirectory: string): string {
  return join(runtimeDirectory, SAFE_WORKING_SUBDIR);
}
