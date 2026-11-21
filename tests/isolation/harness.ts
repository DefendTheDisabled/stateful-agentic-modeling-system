import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SUPERVISOR_DESCRIPTOR_ENV } from './supervision.js';

export const PROTECTED_ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TMP',
  'TEMP',
  'TMPDIR',
  'OPENCODE_DB',
  'OPENCODE_CONFIG_DIR',
  'SAMS_WORKSPACE_ROOT',
  'SAMS_DTD_ROOT',
  'SAMS_BROKER_RUNTIME_DIR',
  'SAMS_MODELS_ROOT',
  'SAMS_BROKER_JOIN_ONLY',
  'SAMS_TEST_ISOLATION_ROOT',
  'SAMS_TEST_SYSTEM_TEMP_ROOT',
  SUPERVISOR_DESCRIPTOR_ENV,
] as const;

export interface IsolationLayout {
  root: string;
  xdgConfigHome: string;
  xdgStateHome: string;
  xdgCacheHome: string;
  xdgDataHome: string;
  home: string;
  appData: string;
  localAppData: string;
  temp: string;
  project: string;
  workspace: string;
  sessionDb: string;
  openCodeConfig: string;
}

const SAFE_INHERITED_ENV_KEYS = [
  'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT',
  'CI', 'TERM', 'NO_COLOR', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'SAMS_TEST_SIGNAL_FIXTURE',
  // Explicit marked public model copy supplied by the owning launcher. No
  // ancestor/HOME/XDG discovery; never point this at an ordinary user's cache.
  'SAMS_TEST_PUBLIC_MODELS_ROOT',
  'SAMS_TEST_COMPILED_OPENCODE',
  // Material that does not ship with SAMS (tests/fixtures/external-material.ts):
  // the private parent repository, an OpenCode checkout and an earlier SAMS
  // build used as an oracle. Each names a folder to read; when absent, the
  // tests that need it skip and print why.
  'SAMS_TEST_PRIVATE_PARENT',
  'SAMS_TEST_OPENCODE_CORE',
  'SAMS_TEST_SAMS_CONTROL',
  // CP121: owning Linux runner's public CPU-only bundle, never a GPU or user cache.
  'SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE',
  // Release item M: the DTD daily service config that release-m.test.ts reads, read-only. Unset, those checks skip.
  'SAMS_TEST_DTD_SERVICE_CONFIG',
  // CP-063 Stage B. The opt-in marker for the VRAM-gated real-chain GPU arm
  // (`embedding-broker-end-to-end`). It must be INHERITED rather than set per run: the child
  // that evaluates `test.skipIf` is the isolated test process, and a marker that stops at the
  // supervisor makes the arm skip while the runner still exits 0 — a silent non-run that reads
  // as a pass. Precedent is `SAMS_TEST_SIGNAL_FIXTURE` directly above; the key carries no
  // path, no secret, and no isolation-relevant state, so inheriting it costs the layout
  // nothing.
  'CP063_GPU',
  // CP-063 Stage B, Fresh B-2. **Measured, not guessed** — and the two previous guesses at
  // this failure (name resolution, then PATH) were both wrong, which is why it was settled by
  // bisection instead of a third.
  //
  // `nvidia-smi.exe` launches and runs fine in the isolated child; what fails is NVML's own
  // init, which reports `Failed to initialize NVML: Unknown Error` on stdout and **exit 255
  // with empty stderr**. The necessary-and-sufficient condition is the presence of at least
  // ONE of `ProgramFiles` / `ProgramW6432`. Established in both directions rather than
  // additively only: adding either to the isolated set flips 255 -> 0, and removing **both**
  // from a full environment reproduces 255 (removing either alone does not, because on this
  // host they hold the same value and each covers for the other). 22 other candidates —
  // `DriverData` among them — were tested individually and changed nothing.
  //
  // Both are listed so a host where they legitimately differ is still covered. They are
  // machine-invariant OS paths: no secret, no isolation-relevant state, and nothing pointing
  // into the isolation root — the same argument `CP063_GPU` carries directly above.
  //
  // Without this the §13.5.1 clause-3 gate is unmeasurable exactly where it must hold: the
  // free-VRAM reading *immediately preceding* a model-loading spawn is taken by the test
  // process, and an instrument that cannot answer there leaves the universal unmet.
  'ProgramFiles', 'ProgramW6432',
] as const;

export function isProtectedEnvironmentKey(
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalize = platform === 'win32'
    ? (value: string) => value.toLowerCase()
    : (value: string) => value;
  const normalized = normalize(key);
  return PROTECTED_ENV_KEYS.some(protectedKey => normalize(protectedKey) === normalized);
}

function comparable(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function assertSafeIsolationRoot(rootPath: string): string {
  const systemTemp = realpathSync.native(resolve(process.env.SAMS_TEST_SYSTEM_TEMP_ROOT ?? tmpdir()));
  const root = resolve(rootPath);
  if (comparable(root) === comparable(systemTemp) || !isWithin(systemTemp, root)) {
    throw new Error(`Test isolation root must be a strict child of the OS temp root: ${root}`);
  }
  let current = systemTemp;
  for (const segment of relative(systemTemp, root).split(sep)) {
    current = join(current, segment);
    if (!existsSync(current)) break;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || comparable(realpathSync.native(current)) !== comparable(current)) {
      throw new Error(`Test isolation root crosses a symbolic/reparse path: ${current}`);
    }
  }
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const realRoot = realpathSync.native(root);
  if (comparable(realRoot) !== comparable(root) || !isWithin(systemTemp, realRoot)) {
    throw new Error(`Test isolation root is redirected: ${root}`);
  }
  return realRoot;
}

export function assertPathInsideIsolationRoot(candidatePath: string, rootPath = getCurrentIsolationRoot()): string {
  const root = realpathSync.native(resolve(rootPath));
  const candidate = resolve(candidatePath);
  if (!isWithin(root, candidate)) throw new Error(`Test path escapes isolation root: ${candidate}`);
  let current = root;
  const rel = relative(root, candidate);
  for (const segment of rel === '' ? [] : rel.split(sep)) {
    current = join(current, segment);
    if (!existsSync(current)) break;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || comparable(realpathSync.native(current)) !== comparable(current)) {
      throw new Error(`Test path crosses a symbolic/reparse path: ${current}`);
    }
  }
  return candidate;
}

export function describeIsolationLayout(root: string): IsolationLayout {
  return {
    root,
    xdgConfigHome: join(root, 'xdg-config'),
    xdgStateHome: join(root, 'xdg-state'),
    xdgCacheHome: join(root, 'xdg-cache'),
    xdgDataHome: join(root, 'xdg-data'),
    home: join(root, 'home'),
    appData: join(root, 'appdata'),
    localAppData: join(root, 'localappdata'),
    temp: join(root, 'tmp'),
    project: join(root, 'project'),
    workspace: join(root, 'workspace'),
    sessionDb: join(root, 'session', 'opencode.db'),
    openCodeConfig: join(root, 'xdg-config', 'opencode'),
  };
}

export function createIsolationLayout(rootPath: string): IsolationLayout {
  const root = assertSafeIsolationRoot(rootPath);
  const layout = describeIsolationLayout(root);
  for (const path of Object.values(layout)) {
    const directory = path === layout.sessionDb ? resolve(path, '..') : path;
    assertPathInsideIsolationRoot(directory, root);
    mkdirSync(directory, { recursive: true });
  }
  return layout;
}

export function buildIsolatedProcessEnvironment(
  layout: IsolationLayout,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  metadata: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const systemTemp = realpathSync.native(resolve(process.env.SAMS_TEST_SYSTEM_TEMP_ROOT ?? tmpdir()));
  for (const key of Object.keys(metadata)) {
    if (isProtectedEnvironmentKey(key)) {
      throw new Error(`Protected test environment override rejected: ${key}`);
    }
  }
  const inherited = Object.fromEntries(SAFE_INHERITED_ENV_KEYS
    .filter(key => baseEnvironment[key] !== undefined)
    .map(key => [key, baseEnvironment[key]]));
  return {
    ...inherited,
    ...metadata,
    XDG_CONFIG_HOME: layout.xdgConfigHome,
    XDG_STATE_HOME: layout.xdgStateHome,
    XDG_CACHE_HOME: layout.xdgCacheHome,
    XDG_DATA_HOME: layout.xdgDataHome,
    HOME: layout.home,
    USERPROFILE: layout.home,
    APPDATA: layout.appData,
    LOCALAPPDATA: layout.localAppData,
    TMP: layout.temp,
    TEMP: layout.temp,
    TMPDIR: layout.temp,
    OPENCODE_DB: layout.sessionDb,
    OPENCODE_CONFIG_DIR: layout.openCodeConfig,
    SAMS_WORKSPACE_ROOT: layout.workspace,
    SAMS_DTD_ROOT: '',
    SAMS_TEST_PROCESS: '1',
    SAMS_TEST_ISOLATION_ROOT: layout.root,
    SAMS_TEST_SYSTEM_TEMP_ROOT: systemTemp,
  };
}

export function getCurrentIsolationRoot(): string {
  const configured = process.env.SAMS_TEST_ISOLATION_ROOT?.trim();
  if (!configured) throw new Error('The SAMS test preload did not establish an isolation root');
  return assertSafeIsolationRoot(configured);
}

export function getCurrentIsolationLayout(): IsolationLayout {
  return createIsolationLayout(getCurrentIsolationRoot());
}

export function buildCurrentIsolatedChildEnvironment(metadata: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return buildIsolatedProcessEnvironment(getCurrentIsolationLayout(), process.env, metadata);
}
