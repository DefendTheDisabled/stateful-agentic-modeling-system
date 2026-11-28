/**
 * Who can read a project's records (README "Privacy and security"; docs/operations.md, "Who can read a project's
 * records"). The docs promise two things this file holds SAMS to:
 *
 * 1. A `.state` folder that already exists, for example one the user created with permissions of their choosing before
 *    SAMS first ran in the project, is used as it is: activation and a backup leave its permissions unchanged.
 * 2. What SAMS then creates inside it (the database and SQLite's `-wal` and `-shm` files, `.gitignore`, the backup
 *    folder and a backup) is covered by those permissions: on Windows each item inherits the folder's DACL and grants
 *    no one else; on Linux the folder's own mode keeps other accounts out of everything inside.
 *
 * Each platform also runs the default case as a control: a `.state` SAMS creates itself follows its parent, so a
 * project folder open to other accounts (here, BUILTIN\Users on Windows; the umask's mode on Linux) opens its
 * records to them too. The same assertions that pass for the user-made folder fail for the control, so the checks
 * discriminate rather than pass by silence.
 *
 * Author: Partner-Opus 2026-11-27T18:05-06:00, SAMS-04 docs member (a04docs).
 */
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** Activate SAMS in the project through the v2 host's own setup, then write one backup into `.state/backups`. */
async function activateAndBackUp(f: ReturnType<typeof home>): Promise<{ state: SAMSPluginState; stateDir: string }> {
  const h = fakeHost(f.directory);
  h.options = { projectRoots: [f.root] };
  h.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }];
  let state: SAMSPluginState | undefined;
  cleanups.push(await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, value) { state = value; } }));
  expect(state?.db).toBeTruthy();
  const stateDir = join(f.directory, '.state');
  const backup = await performBackup(state!.db!, 1, { ...getDefaultBackupConfig(), brotliMaxSize: 0 }, f.directory, false, true);
  expect(backup).not.toBeNull();
  return { state: state!, stateDir };
}

/** Everything SAMS made in `.state` that the docs speak for; each must exist, so a missing one cannot pass silently. */
function createdInside(stateDir: string): string[] {
  const backups = join(stateDir, 'backups');
  const backupFiles = existsSync(backups) ? readdirSync(backups).filter(name => name.startsWith('sams-')) : [];
  expect(backupFiles.length).toBeGreaterThan(0);
  const items = [join(stateDir, 'sams.db'), join(stateDir, 'sams.db-wal'), join(stateDir, 'sams.db-shm'),
    join(stateDir, '.gitignore'), backups, ...backupFiles.map(name => join(backups, name))];
  for (const item of items) expect(existsSync(item), item).toBe(true);
  return items;
}

const USERS = 'S-1-5-32-545', SYSTEM = 'S-1-5-18', ADMINISTRATORS = 'S-1-5-32-544';

test.skipIf(process.platform !== 'win32')('Windows: a .state the user made private stays as made, and SAMS\'s files inside grant no one else', async () => {
  // Loaded only here: the FFI module binds Windows DLLs when imported.
  const { createWindowsChannelAdapter, daclIsWhollyInherited, parseSddlFacts } = await import('../../../src/embedding/broker/adapter-win32.js');
  const { applyProtectedDaclToPath, readPathSecurity } = await import('../../../src/embedding/broker/ffi-win32.js');
  const sid = createWindowsChannelAdapter().currentUserSid();
  expect(sid).not.toBeNull();
  const sddl = (path: string): string => { const read = readPathSecurity(path); expect(read.rc, path).toBe(0); return read.sddl!; };
  const granted = (path: string): string[] => [...parseSddlFacts(sddl(path))!.grantedPrincipals].sort();
  const profileShape = [sid!, SYSTEM, ADMINISTRATORS].sort();
  // A project folder that, like C:\projects under a drive root's defaults, lets every local account read what is in it.
  const openProject = (path: string) => expect(applyProtectedDaclToPath(path,
    `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FR;;;BU)`).rc).toBe(0);

  // Control: SAMS creates .state itself, and its records are open to BUILTIN\Users through the project folder.
  const control = home('a04-win-control');
  openProject(control.directory);
  const made = await activateAndBackUp(control);
  expect(daclIsWhollyInherited(sddl(made.stateDir))).toBe(true);
  for (const item of createdInside(made.stateDir)) expect(granted(item), item).toContain(USERS);

  // The documented route: the user creates .state first, with access for themselves, SYSTEM and Administrators only.
  const own = home('a04-win-own');
  openProject(own.directory);
  const stateDir = join(own.directory, '.state');
  mkdirSync(stateDir);
  expect(applyProtectedDaclToPath(stateDir, `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`).rc).toBe(0);
  const before = sddl(stateDir);
  expect(granted(stateDir)).toEqual(profileShape);
  const used = await activateAndBackUp(own);
  expect(used.state.dbPath).toBe(join(stateDir, 'sams.db'));
  expect(sddl(stateDir)).toBe(before);
  for (const item of createdInside(stateDir)) {
    expect(daclIsWhollyInherited(sddl(item)), item).toBe(true);
    expect(granted(item), item).toEqual(profileShape);
  }
});

test.skipIf(process.platform !== 'linux')('Linux: a .state the user made 0700 stays 0700 with SAMS\'s files inside it', async () => {
  const mode = (path: string) => statSync(path).mode & 0o777;
  const umask = process.umask();

  // Control: a .state SAMS creates takes the umask's mode, which with the common 022 lets other accounts in.
  const control = home('a04-linux-control');
  chmodSync(control.directory, 0o755);
  const made = await activateAndBackUp(control);
  expect(mode(made.stateDir)).toBe(0o777 & ~umask);
  createdInside(made.stateDir);

  // The documented route: `mkdir -m 700 .state` before SAMS first runs in the project.
  const own = home('a04-linux-own');
  chmodSync(own.directory, 0o755);
  const stateDir = join(own.directory, '.state');
  mkdirSync(stateDir, { mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const used = await activateAndBackUp(own);
  expect(used.state.dbPath).toBe(join(stateDir, 'sams.db'));
  expect(mode(stateDir)).toBe(0o700);
  createdInside(stateDir);
  // The control discriminates only where the umask leaves other accounts a way in.
  if ((0o777 & ~umask & 0o007) !== 0) expect(mode(made.stateDir)).not.toBe(mode(stateDir));
});
