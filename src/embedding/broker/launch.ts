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
 *    would pick. CP-stm-093 A2 separates candidate resolution from metadata-only script
 *    proof before election/repair. A wrong interpreter is an uncounted typed preflight.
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

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  { key: 'BUN_BE_BUN', why: 'Fixed at 1, never inherited: compiled OpenCode must execute the external Bun script, not its bundled application.' },
];

/** Explicitly NOT inherited, recorded so the exclusions are reviewable rather than implicit. */
export const DELIBERATELY_EXCLUDED_ENVIRONMENT: ReadonlyArray<{ key: string; why: string }> = [
  { key: 'PATH', why: 'The interpreter is invoked fully qualified, so PATH is unnecessary; inheriting it would import arbitrary operator state into a custody-critical process.' },
  { key: 'USERNAME / USERDOMAIN / COMPUTERNAME', why: 'Identity material with no operational need; §4.1 keeps diagnostics content-free.' },
  { key: 'TEMP / TMP', why: 'A broker process must not inherit an ambient temp root; where scratch is needed it is given an explicit path.' },
  { key: 'NODE_OPTIONS / arbitrary BUN_*', why: 'Would let ambient configuration change the runtime. Only the fixed BUN_BE_BUN=1 constant is supplied.' },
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
    if (key === 'BUN_BE_BUN') continue;
    const v = source[key];
    if (typeof v === 'string' && v.length > 0) out[key] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (!MINIMAL_ENVIRONMENT_ALLOWLIST.some((entry) => entry.key === k)) {
      throw new Error(`environment override '${k}' is not on the broker allowlist`);
    }
    if (k === 'BUN_BE_BUN' && v !== '1') throw new Error('broker Bun mode must be 1');
    out[k] = v;
  }
  out.BUN_BE_BUN = '1';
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
 * Resolve the interpreter CANDIDATE; this synchronous file check is not script proof.
 *
 * §7.2a is explicit that `process.execPath` is not assumed correct, because OpenCode
 * launches through `bun x bun@1.3.14`. This therefore prefers an explicitly configured
 * path and, either way, validates that the result exists and is a file before it is used.
 * Async qualification below proves execution, before any counted launch.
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

/* CP-stm-093 A2: qualification is client preflight, NEVER a counted spawn. */
export const INTERPRETER_PROOF_VERSION = 'sams.broker.interpreter/1';
export const INTERPRETER_QUALIFIER = 'cp093-a2-2';
export const INTERPRETER_PROOF_TIMEOUT_MS = 2_000;
export const BROKER_CONDITIONS: readonly string[] = Object.freeze(['browser']);
export const INTERPRETER_METADATA_CAP_BYTES = 4_096;

/** Fixed shipped code. The fresh challenge is argv data, never interpolated/evaluated code. */
export const INTERPRETER_PROBE_SCRIPT = `
const conditions = [];
for (let i = 0; i < process.execArgv.length; i++) {
  const a = process.execArgv[i];
  if (a.startsWith('--conditions=')) conditions.push(a.slice(13));
  else if (a === '--conditions') conditions.push(process.execArgv[++i]);
}
console.log(JSON.stringify({
  schema: 'sams.broker.interpreter/1', challenge: process.argv.at(-1),
  bun: process.versions.bun ?? null, platform: process.platform, arch: process.arch,
  mode: process.env.BUN_BE_BUN === '1' ? 'bun-script' : null,
  conditions: conditions.sort()
}));`;

export interface InterpreterProof {
  readonly schema: typeof INTERPRETER_PROOF_VERSION;
  readonly qualifier: typeof INTERPRETER_QUALIFIER;
  readonly buildIdentity: string;
  readonly path: string;
  readonly fileIdentity: string;
  readonly bunVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly mode: 'bun-script';
  readonly conditions: readonly string[];
  readonly source: 'probe' | 'executing-script';
}

export interface InterpreterPreflightDetail {
  readonly cause: 'candidate_unavailable' | 'probe_timeout' | 'probe_failed'
    | 'probe_response_invalid' | 'interpreter_changed' | 'proof_unavailable';
  readonly retryable: boolean;
  readonly action: 'retry_preflight' | 'select_script_capable_bun';
}
export type InterpreterQualification =
  | { readonly ok: true; readonly proof: InterpreterProof }
  | { readonly ok: false; readonly detail: InterpreterPreflightDetail };

export interface InterpreterProbeRequest {
  readonly commandLine: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}
export interface InterpreterProbeChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}
/** Concrete production spawning belongs ONLY to client composition. */
export type InterpreterProbeSpawner = (request: InterpreterProbeRequest) => InterpreterProbeChild;

interface PendingInterpreterProof {
  readonly promise: Promise<InterpreterQualification>;
  /** An unanswered kill remains owned; it cannot wedge callers or multiply probe children. */
  retirement?: {
    readonly child: InterpreterProbeChild;
    readonly root: string | undefined;
    readonly completion: Promise<void>;
  };
}
interface InterpreterCache {
  readonly positive: Map<string, InterpreterProof>;
  readonly pending: Map<string, PendingInterpreterProof>;
}
const INTERPRETER_CACHE_KEY = Symbol.for(`dtd.sams.broker-interpreter.${INTERPRETER_QUALIFIER}`);
function interpreterCache(): InterpreterCache {
  const realm = globalThis as typeof globalThis & { [INTERPRETER_CACHE_KEY]?: InterpreterCache };
  const existing = realm[INTERPRETER_CACHE_KEY];
  if (existing) {
    if (!(existing.positive instanceof Map) || !(existing.pending instanceof Map)) {
      throw new Error('incompatible interpreter cache');
    }
    return existing;
  }
  return realm[INTERPRETER_CACHE_KEY] = { positive: new Map(), pending: new Map() };
}

/** No hashes of a 100+ MB executable on the hot path; native file ID and change metadata. */
function interpreterFile(path: string): { path: string; identity: string } | null {
  try {
    const canonical = realpathSync.native(path);
    const stat = statSync(canonical, { bigint: true });
    if (!stat.isFile()) return null;
    // Signed-negative NTFS IDs are valid; preserve them losslessly rather than reject them.
    return { path: canonical, identity: [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(':') };
  } catch { return null; }
}

function conditionsFromArgv(argv: readonly string[]): string[] {
  const conditions: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--conditions=')) conditions.push(a.slice(13));
    else if (a === '--conditions' && argv[i + 1]) conditions.push(argv[++i]!);
  }
  return conditions.sort();
}

export function interpreterProofMatches(
  proof: InterpreterProof | undefined,
  path = process.execPath,
  conditions: readonly string[] = BROKER_CONDITIONS,
  buildIdentity?: string,
): proof is InterpreterProof {
  if (!proof || proof.schema !== INTERPRETER_PROOF_VERSION || proof.qualifier !== INTERPRETER_QUALIFIER
    || proof.mode !== 'bun-script' || proof.platform !== process.platform || proof.arch !== process.arch
    || typeof proof.bunVersion !== 'string' || !/^\d+\.\d+\.\d+[^\s]{0,64}$/.test(proof.bunVersion)
    || (buildIdentity !== undefined && proof.buildIdentity !== buildIdentity)
    || JSON.stringify(proof.conditions) !== JSON.stringify([...conditions].sort())) return false;
  return interpreterFile(path)?.identity === proof.fileIdentity;
}

/** Entry-composed evidence: a compiled app process alone cannot mint a script receipt. */
export function executingInterpreterProof(scriptPath: string, buildIdentity: string): InterpreterProof {
  const file = interpreterFile(process.execPath);
  const main = typeof Bun !== 'undefined' ? Bun.main : '';
  if (!file || !process.versions.bun || process.env.BUN_BE_BUN !== '1'
    || !isAbsolute(main) || realpathSync.native(main) !== realpathSync.native(scriptPath)) {
    throw new Error('executing Bun script proof unavailable');
  }
  const conditions = conditionsFromArgv(process.execArgv);
  if (JSON.stringify(conditions) !== JSON.stringify(BROKER_CONDITIONS)) {
    throw new Error('executing Bun script conditions mismatch');
  }
  return Object.freeze({
    schema: INTERPRETER_PROOF_VERSION, qualifier: INTERPRETER_QUALIFIER, buildIdentity,
    path: file.path, fileIdentity: file.identity, bunVersion: process.versions.bun,
    platform: process.platform, arch: process.arch, mode: 'bun-script', conditions: Object.freeze(conditions),
    source: 'executing-script',
  });
}

/** Probe-only roots. The target broker environment remains the original six keys + Bun mode. */
export function interpreterProbeEnvironment(root: string, source = process.env): Record<string, string> {
  const env: Record<string, string> = { BUN_BE_BUN: '1' };
  for (const key of ['SystemRoot', 'windir', 'PATHEXT']) {
    const value = source[key];
    if (value) env[key] = value;
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    const directory = join(root, key.toLowerCase());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    env[key] = directory;
  }
  return env;
}

/** Coalesced, positive-only, identity/build/conditions-qualified cache across module copies. */
export async function qualifyBrokerInterpreter(options: {
  readonly interpreterPath?: string;
  readonly buildIdentity: string;
  readonly conditions?: readonly string[];
  readonly spawn: InterpreterProbeSpawner;
}): Promise<InterpreterQualification> {
  const deadline = performance.now() + INTERPRETER_PROOF_TIMEOUT_MS;
  const refused = (cause: InterpreterPreflightDetail['cause'], retryable = true): InterpreterQualification =>
    ({ ok: false, detail: { cause, retryable, action: retryable ? 'retry_preflight' : 'select_script_capable_bun' } });
  const candidate = resolveInterpreter(options.interpreterPath);
  if (!candidate.ok) return refused('candidate_unavailable');
  const file = interpreterFile(candidate.path);
  if (!file) return refused('candidate_unavailable');
  const conditions = [...(options.conditions ?? BROKER_CONDITIONS)].sort();
  const key = JSON.stringify([INTERPRETER_QUALIFIER, options.buildIdentity, file.identity, conditions]);
  let cache: InterpreterCache;
  try { cache = interpreterCache(); } catch { return refused('proof_unavailable'); }
  const positive = cache.positive.get(key);
  if (positive && interpreterProofMatches(positive, file.path, conditions, options.buildIdentity)) {
    return { ok: true, proof: Object.freeze({ ...positive, path: file.path }) };
  }
  const pending = cache.pending.get(key);
  if (pending) return pending.promise;

  let retirement: PendingInterpreterProof['retirement'];
  const run = async (): Promise<InterpreterQualification> => {
    let root: string | undefined;
    let child: InterpreterProbeChild | undefined;
    let childExited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cause: InterpreterPreflightDetail['cause'] = 'probe_failed';
    try {
      root = mkdtempSync(join(tmpdir(), 'sams-broker-interpreter-'));
      const env = interpreterProbeEnvironment(root);
      const cwd = join(root, 'cwd');
      mkdirSync(cwd, { mode: 0o700 });
      const config = join(root, 'bunfig.toml');
      writeFileSync(config, '');
      const challenge = randomBytes(32).toString('hex');
      child = options.spawn({
        commandLine: [file.path, '--no-env-file', `--config=${config}`,
          ...conditions.map(c => `--conditions=${c}`), '--eval', INTERPRETER_PROBE_SCRIPT, challenge],
        cwd, env,
      });
      void child.exited.then(() => { childExited = true; }, () => {});
      const drain = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        let length = 0;
        const reader = stream.getReader();
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) return Buffer.concat(chunks, length);
            length += next.value.byteLength;
            if (length > INTERPRETER_METADATA_CAP_BYTES) {
              cause = 'probe_response_invalid';
              throw new Error('interpreter metadata cap');
            }
            chunks.push(Buffer.from(next.value));
          }
        } finally { reader.releaseLock(); }
      };
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cause = 'probe_timeout'; reject(new Error('interpreter timeout')); }, Math.max(0, deadline - performance.now()));
      });
      const [stdout, stderr, code] = await Promise.race([
        Promise.all([drain(child.stdout), drain(child.stderr), child.exited]), timeout,
      ]);
      // A late answer cannot win merely because event-loop timers have not run yet.
      if (performance.now() > deadline) return refused('probe_timeout');
      if (code !== 0) return refused('probe_failed');
      let wire: string;
      try { wire = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim(); }
      catch { return refused('probe_response_invalid', false); }
      if (wire.length === 0) return refused('probe_failed');
      let response: Record<string, unknown>;
      try { response = JSON.parse(wire); }
      catch { return refused('probe_response_invalid', false); }
      if (!response || typeof response !== 'object' || Array.isArray(response)
        || Object.keys(response).sort().join(',') !== 'arch,bun,challenge,conditions,mode,platform,schema'
        || response.schema !== INTERPRETER_PROOF_VERSION || response.challenge !== challenge
        || response.mode !== 'bun-script' || response.platform !== process.platform || response.arch !== process.arch
        || typeof response.bun !== 'string' || !/^\d+\.\d+\.\d+[^\s]{0,64}$/.test(response.bun)
        // The shipped literal emits compact JSON once. Reject duplicates and extra output,
        // rather than let JSON.parse silently choose a last duplicate metadata field.
        || wire !== JSON.stringify(response)
        || JSON.stringify(response.conditions) !== JSON.stringify(conditions) || stderr.length !== 0) {
        return refused('probe_response_invalid', false);
      }
      if (interpreterFile(file.path)?.identity !== file.identity) return refused('interpreter_changed');
      const proof: InterpreterProof = Object.freeze({
        schema: INTERPRETER_PROOF_VERSION, qualifier: INTERPRETER_QUALIFIER, buildIdentity: options.buildIdentity,
        path: file.path, fileIdentity: file.identity, bunVersion: response.bun,
        platform: process.platform, arch: process.arch, mode: 'bun-script',
        conditions: Object.freeze(conditions), source: 'probe',
      });
      cache.positive.set(key, proof);
      return { ok: true, proof };
    } catch { return refused(cause, (cause as InterpreterPreflightDetail['cause']) !== 'probe_response_invalid'); }
    finally {
      if (timer) clearTimeout(timer);
      if (child) {
        // A kill request is not proof of exit. Keep the captured child/root until reaped,
        // but never let a kernel-stuck child turn the 2-second proof into an infinite wait.
        if (!childExited) { try { child.kill(); } catch { /* already exited */ } }
        if (!childExited) {
          const ownedChild = child;
          const ownedRoot = root;
          root = undefined;
          const completion = ownedChild.exited.then(() => {
            if (ownedRoot) { try { rmSync(ownedRoot, { recursive: true, force: true }); } catch { /* owned residue */ } }
          });
          void completion.catch(() => { /* retain ownership when no exit witness is available */ });
          retirement = { child: ownedChild, root: ownedRoot, completion };
          // Reaping uses only time left in the ORIGINAL deadline, never a fresh grace period.
          const remaining = deadline - performance.now();
          if (remaining > 0) {
            let reapTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([completion.catch(() => {}), new Promise<void>(resolve => {
                reapTimer = setTimeout(resolve, Math.min(25, remaining));
              })]);
            } finally { if (reapTimer) clearTimeout(reapTimer); }
          }
        }
      }
      if (root) { try { rmSync(root, { recursive: true, force: true }); } catch { /* owned residue, no authority elsewhere */ } }
    }
  };
  const promise = run();
  const entry: PendingInterpreterProof = { promise };
  cache.pending.set(key, entry);
  try { return await promise; }
  finally {
    const release = (): void => { if (cache.pending.get(key) === entry) cache.pending.delete(key); };
    if (retirement) {
      // This is live child ownership, not a cached negative verdict: callers get the settled
      // retryable refusal promptly, no second child piles up, and exit automatically reopens proof.
      entry.retirement = retirement;
      void retirement.completion.then(release, () => { /* no exit witness: keep captured ownership */ });
    } else release();
  }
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
    if (process.platform === 'linux') {
      // Literal lazy edge, also seen by the purity walker. No binding on Windows.
      const linux = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
      linux.validateEffectiveLinuxRuntime(runtimeDirectory);
      linux.ensurePrivateLinuxDirectory(dir);
    } else if (!existsSync(dir)) {
      // SAMS-01 round 2: not recursive, so a runtime folder that has gone since it was qualified
      // is not recreated here as an ordinary folder.
      mkdirSync(dir);
    }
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
  /** Prepared outside counted startup; launch builders never run an interpreter probe. */
  readonly interpreterProof?: InterpreterProof;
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
  if (!interpreterProofMatches(options.interpreterProof, interpreter.path, options.conditions ?? BROKER_CONDITIONS)) {
    return { ok: false, reason: 'interpreter: completed matching script proof required' };
  }

  const cwd = verifySafeWorkingDirectory(options.workingDirectory);
  if (!cwd.ok) return { ok: false, reason: `working directory: ${cwd.reason}` };

  if (!isAbsolute(options.scriptPath) || !existsSync(options.scriptPath)) {
    return { ok: false, reason: 'script path must be absolute and exist' };
  }

  const conditions = options.conditions ?? BROKER_CONDITIONS;
  const args = [
    ...(process.platform === 'linux' ? ['--no-env-file'] : []),
    ...conditions.map((c) => `--conditions=${c}`),
    options.scriptPath,
    ...(options.scriptArgs ?? []),
  ];

  let environment: Record<string, string>;
  if (process.platform === 'linux') {
    const linux = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
    try {
      const run = linux.verifyPrivateLinuxDirectory(options.workingDirectory);
      environment = { BUN_BE_BUN: '1', XDG_CACHE_HOME: options.cacheRoot, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      // These are private empty startup roots, not inherited profile/preload or
      // loader settings. The model's actual root is the CP-097 private argv pair.
      for (const [key, child] of Object.entries({ HOME: 'home', XDG_CONFIG_HOME: 'config',
        XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', TMPDIR: 'tmp' })) {
        environment[key] = linux.ensurePrivateLinuxDirectory(join(run, child));
      }
    } catch { return { ok: false, reason: 'linux_runtime_directory_unavailable' }; }
  } else environment = buildAllowlistedEnvironment({ XDG_CACHE_HOME: options.cacheRoot });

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

/** CP-stm-121: reuse the executing worker's already-qualified interpreter. No
 * new interpreter probe/PATH lookup; native exec gets a separate environment. */
export function buildLlamaShimLaunchSpec(options: {
  readonly workingDirectory: string; readonly cacheRoot: string; readonly interpreterProof: InterpreterProof;
  readonly worker: { readonly pid: number; readonly startTicks: string };
  readonly workerGeneration: string;
}): LaunchSpecResult {
  if (process.platform !== 'linux' || process.arch !== 'x64') return { ok: false, reason: 'linux_native_abi_unqualified' };
  if (!/^[0-9a-f]{32}$/.test(options.workerGeneration)) return { ok: false, reason: 'linux_worker_generation_unqualified' };
  return buildBrokerLaunchSpec({ ...options, interpreterPath: options.interpreterProof.path,
    scriptPath: fileURLToPath(new URL('./llama-shim.ts', import.meta.url)),
    scriptArgs: ['--worker-pid', String(options.worker.pid), '--worker-start', options.worker.startTicks,
      '--worker-generation', options.workerGeneration] });
}

/** The runtime-directory subpath used as the fixed safe working directory. */
export const SAFE_WORKING_SUBDIR = 'run';

export function safeWorkingDirectoryFor(runtimeDirectory: string): string {
  return join(runtimeDirectory, SAFE_WORKING_SUBDIR);
}
