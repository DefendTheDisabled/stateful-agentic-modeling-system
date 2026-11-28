/**
 * Who can read a project's records (README "Privacy and security"; docs/operations.md, "Who can read a project's
 * records"). The docs promise two things this file holds SAMS to:
 *
 * 1. A `.state` folder that already exists, for example one the user created with permissions of their choosing before
 *    SAMS first ran in the project, is used as it is: activation and a backup leave its permissions unchanged, whether
 *    it is private or shared. SAMS neither opens a private one nor closes a shared one (state-model:1377: access goes
 *    through the folder's own permissions, with no SAMS scheme).
 * 2. What SAMS then creates inside it (the database and SQLite's `-wal` and `-shm` files, `.gitignore`, the backup
 *    folder and a backup) is covered by those permissions: on Windows each item inherits the folder's DACL; on Linux
 *    the folder's own mode decides whether other accounts can reach anything inside.
 *
 * Each platform also runs the default case as a control: a `.state` SAMS creates itself follows its parent, so a
 * project folder open to other accounts (here, a project folder granting BUILTIN\Users read on Windows; umask 022 on
 * Linux) opens its records to them too. The privacy checks that pass for the user-made private folder fail for the
 * control and for the pre-existing shared folder, so they discriminate rather than pass by silence.
 *
 * Author: Partner-Opus 2026-11-27T18:05-06:00, SAMS-04 docs member (a04docs).
 * Edited by: Partner-Opus 2026-11-27T18:40-06:00 - review round 1: a pre-existing shared .state stays shared; Linux
 * runs under a fixed umask 022; the backup checked is the file performBackup returned. Round 2: a folder counts as
 * open to others only with both read and search permission.
 */
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { setup } from '../../../src/host/v2/server.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { closeCachedTargetDbs } from '../../../src/core/federation.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { getDefaultBackupConfig, performBackup } from '../../../src/lifecycle/backup.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeCachedTargetDbs(); setRemoteDatabaseAdmission(); resetEmbeddingHealthForTests();
});

/** A contained home with SAMS on for its project; no periodic backups, so the test makes the one it checks. */
function home(label: string) {
  const f = fixture(label), xdg = join(f.root, 'config');
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  writeFileSync(join(xdg, 'opencode/sams.json'), JSON.stringify({ ...CONFIG_DEFAULTS, federation_root: false,
    backup_enabled: false, file_include_patterns: ['**/__none__'] }));
  writeFileSync(join(f.config, 'sams.json'), JSON.stringify({ backup_enabled: false }));
  return { ...f, environment: { ...f.environment, XDG_CONFIG_HOME: xdg, SAMS_WORKSPACE_ROOT: f.root } };
}

/**
 * Activate SAMS in the project through the v2 host's own setup, write one backup into `.state/backups`, and return
 * everything SAMS made in `.state` that the docs speak for. Each item must exist, so a missing one cannot pass silently.
 */
async function activateAndBackUp(f: ReturnType<typeof home>): Promise<{ stateDir: string; items: string[] }> {
  const h = fakeHost(f.directory);
  h.options = { projectRoots: [f.root] };
  h.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }];
  let state: SAMSPluginState | undefined;
  cleanups.push(await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, value) { state = value; } }));
  expect(state?.db).toBeTruthy();
  const stateDir = join(f.directory, '.state');
  expect(state!.dbPath).toBe(join(stateDir, 'sams.db'));
  const backup = await performBackup(state!.db!, 1, { ...getDefaultBackupConfig(), brotliMaxSize: 0 }, f.directory, false, true);
  expect(backup).not.toBeNull();
  const backups = join(stateDir, 'backups');
  expect(dirname(backup!.path)).toBe(backups);
  expect(lstatSync(backup!.path).isFile()).toBe(true);
  const items = [join(stateDir, 'sams.db'), join(stateDir, 'sams.db-wal'), join(stateDir, 'sams.db-shm'),
    join(stateDir, '.gitignore'), backups, backup!.path];
  for (const item of items) expect(existsSync(item), item).toBe(true);
  return { stateDir, items };
}

const USERS = 'S-1-5-32-545', SYSTEM = 'S-1-5-18', ADMINISTRATORS = 'S-1-5-32-544';

test.skipIf(process.platform !== 'win32')('Windows: an existing .state keeps its DACL, private or shared, and SAMS\'s files inside inherit it', async () => {
  // Loaded only here: the FFI module binds Windows DLLs when imported.
  const { createWindowsChannelAdapter, daclIsWhollyInherited, parseSddlFacts } = await import('../../../src/embedding/broker/adapter-win32.js');
  const { applyProtectedDaclToPath, readPathSecurity } = await import('../../../src/embedding/broker/ffi-win32.js');
  const sid = createWindowsChannelAdapter().currentUserSid();
  expect(sid).not.toBeNull();
  const sddl = (path: string): string => { const read = readPathSecurity(path); expect(read.rc, path).toBe(0); return read.sddl!; };
  const granted = (path: string): string[] => [...parseSddlFacts(sddl(path))!.grantedPrincipals].sort();
  const profileShape = [sid!, SYSTEM, ADMINISTRATORS].sort();
  const PRIVATE = `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
  const SHARED = `${PRIVATE}(A;OICI;FR;;;BU)`;
  // A project folder that grants the local Users group read access, as folders under C:\ do by default.
  const openProject = (path: string) => expect(applyProtectedDaclToPath(path, SHARED).rc).toBe(0);
  const preMade = (f: ReturnType<typeof home>, dacl: string) => {
    const stateDir = join(f.directory, '.state');
    mkdirSync(stateDir);
    expect(applyProtectedDaclToPath(stateDir, dacl).rc).toBe(0);
    return sddl(stateDir);
  };

  // Control: SAMS creates .state itself, and its records are open to BUILTIN\Users through the project folder.
  const control = home('a04-win-control');
  openProject(control.directory);
  const made = await activateAndBackUp(control);
  expect(daclIsWhollyInherited(sddl(made.stateDir))).toBe(true);
  for (const item of made.items) expect(granted(item), item).toContain(USERS);

  // The documented route: the user creates .state first, with access for themselves, SYSTEM and Administrators only.
  const own = home('a04-win-own');
  openProject(own.directory);
  const before = preMade(own, PRIVATE);
  expect(granted(join(own.directory, '.state'))).toEqual(profileShape);
  const used = await activateAndBackUp(own);
  expect(sddl(used.stateDir)).toBe(before);
  for (const item of used.items) {
    expect(daclIsWhollyInherited(sddl(item)), item).toBe(true);
    expect(granted(item), item).toEqual(profileShape);
  }

  // A shared .state that already exists stays shared: SAMS does not tighten it either.
  const shared = home('a04-win-shared');
  openProject(shared.directory);
  const sharedBefore = preMade(shared, SHARED);
  const kept = await activateAndBackUp(shared);
  expect(sddl(kept.stateDir)).toBe(sharedBefore);
  for (const item of kept.items) {
    expect(daclIsWhollyInherited(sddl(item)), item).toBe(true);
    expect(granted(item), item).toContain(USERS);
  }
});

test.skipIf(process.platform !== 'linux')('Linux: an existing .state keeps its mode, private or shared, with SAMS\'s files inside it', async () => {
  const mode = (path: string) => statSync(path).mode & 0o777;
  /** Whether an account that is neither the owner nor in the group can open `item`, given the folders down from `.state`. */
  const othersCanOpen = (stateDir: string, item: string) => {
    const steps = relative(stateDir, item).split(sep).filter(Boolean);
    let path = stateDir;
    for (const step of steps) { if ((mode(path) & 0o001) === 0) return false; path = join(path, step); }
    const required = statSync(item).isDirectory() ? 0o005 : 0o004;
    return (mode(item) & required) === required;
  };
  // The common setting, fixed here so the control means the same thing on every machine. The umask is process-wide;
  // this file's tests run one at a time (no --concurrent), so nothing else in the process creates files meanwhile.
  const previous = process.umask(0o022);
  try {
    // Control: a .state SAMS creates takes the umask's mode, so other accounts can open what is inside.
    const control = home('a04-linux-control');
    chmodSync(control.directory, 0o755);
    const made = await activateAndBackUp(control);
    expect(mode(made.stateDir)).toBe(0o755);
    for (const item of made.items) expect(othersCanOpen(made.stateDir, item), item).toBe(true);

    // The documented route: `mkdir -m 700 .state` before SAMS first runs in the project.
    const own = home('a04-linux-own');
    chmodSync(own.directory, 0o755);
    mkdirSync(join(own.directory, '.state'), { mode: 0o700 });
    const used = await activateAndBackUp(own);
    expect(mode(used.stateDir)).toBe(0o700);
    for (const item of used.items) expect(othersCanOpen(used.stateDir, item), item).toBe(false);

    // A shared .state that already exists stays shared: SAMS does not tighten it either.
    const shared = home('a04-linux-shared');
    chmodSync(shared.directory, 0o755);
    mkdirSync(join(shared.directory, '.state'), { mode: 0o755 });
    const kept = await activateAndBackUp(shared);
    expect(mode(kept.stateDir)).toBe(0o755);
    for (const item of kept.items) expect(othersCanOpen(kept.stateDir, item), item).toBe(true);
  } finally {
    process.umask(previous);
  }
});
