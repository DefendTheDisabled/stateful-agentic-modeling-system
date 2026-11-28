/**
 * SAMS-02: session_list, session_read, session_info and the search hint share one target scope, tested on one host.
 *
 * A session is in scope only when its own folder lies inside the home's opt-in: inside a projectRoots entry, not under
 * projectRootsExclude, not a home folder or drive root. Without a workspace it must also be this project's own. With one,
 * the folder is enough: federation membership neither grants that reach nor is needed for it. A refused session is
 * answered as an absent one is, with nothing about it: no title, folder, text, hint or parent link.
 *
 * The host is one fake OpenCode home: its session store (session.get / session.messages) and its database copy
 * (session_v2, which session_list reads) hold the same sessions.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionInfo } from '@sams/opencode-v2';
import { sessionOperations } from '../../../src/host/v2/session-tools.js';
import { projectRootsPolicy, isUnsafeProjectLocation, storageAdmission } from '../../../src/host/v2/project-roots.js';
import * as projectRoots from '../../../src/host/v2/project-roots.js';
import { bindDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { openFederation, registerProject, closeCachedTargetDbs } from '../../../src/core/federation.js';
import { applySchema } from '../../../src/core/schema.js';
import { SessionOwnership, certifySession, directoryKey } from '../../../src/session/session-directory.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { seedProjectMeta } from '../../fixtures/test-helpers.js';
import { stampAsWriteTarget } from '../../fixtures/migration-receipt.js';
import { fakeHost } from './fake-host.js';
import { v2Database, seedSession, seedMessage } from './fixtures/v2-db.js';

const CURRENT = '11111111-1111-4111-8111-1111111111aa', PEER = '22222222-2222-4222-8222-2222222222bb';
const LATE = '33333333-3333-4333-8333-3333333333cc';
const STORE = 'w1:c:/fixture-store';
const opened: Database[] = [];
afterEach(() => { closeCachedTargetDbs(); for (const db of opened.splice(0)) db.close(); });

function projectDb(path: string, name: string, uuid: string): Database {
  mkdirSync(join(path, '.state'), { recursive: true });
  const db = new Database(join(path, '.state', 'sams.db'), { create: true });
  opened.push(db);
  applySchema(db); stampAsWriteTarget(db); seedProjectMeta(db, name);
  for (const [key, value] of [['project_name', name], ['project_uuid', uuid]])
    db.run('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
  return db;
}

/**
 * One home. The current project and an approved peer are federation members inside the root, and the current project
 * moved there from `former`, a folder now under an exclusion. `late` is a member whose folder the home excluded after
 * it registered. `open` is inside the root with no member; `excluded` is under an exclusion; `outside` is outside every
 * root; `home` is the account's home folder inside the root; `alias` is a link from outside every root to `open`.
 */
function home(options: { workspace: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'sams02-scope-'));
  const dirs = {
    current: join(root, 'roots', 'current'), peer: join(root, 'roots', 'peer'), open: join(root, 'roots', 'open'),
    excluded: join(root, 'roots', 'excluded'), former: join(root, 'roots', 'excluded', 'former-current'),
    late: join(root, 'roots', 'late'), outside: join(root, 'outside'), home: join(root, 'roots', 'home'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const alias = join(root, 'alias-to-open');
  symlinkSync(dirs.open, alias, process.platform === 'win32' ? 'junction' : 'dir');
  Object.assign(dirs, { alias });
  const policy = projectRootsPolicy({ projectRoots: [join(root, 'roots')], projectRootsExclude: [dirs.excluded, dirs.late] });
  const homes = [dirs.home];
  const local = projectDb(dirs.current, 'current', CURRENT);
  const peerDb = projectDb(dirs.peer, 'peer', PEER);
  projectDb(dirs.late, 'late', LATE);
  const fed = options.workspace ? openFederation(root) : null;
  if (fed) {
    opened.push(fed);
    registerProject(fed, CURRENT, dirs.former, 'current');
    registerProject(fed, CURRENT, dirs.current, 'current'); // recorded as a move from `former`
    registerProject(fed, PEER, dirs.peer, 'peer');
    registerProject(fed, LATE, dirs.late, 'late');
    // As server.ts binds it: peer databases opened by path pass the same storage admission.
    bindDatabaseAdmission(fed, storageAdmission(policy, homes));
  }

  // Sessions, oldest first: [id, folder, parent]. Each carries its own title and text, which a refused one never shows.
  const sessions: Array<[string, string, string?]> = [
    ['ses_current', dirs.current], ['ses_current_child', dirs.current, 'ses_current'],
    ['ses_peer', dirs.peer], ['ses_peer_child', dirs.peer, 'ses_peer'],
    ['ses_open', dirs.open],
    // Admitted children whose parents are refused or absent: the parent is not named.
    ['ses_kid_of_outside', dirs.current, 'ses_outside'], ['ses_kid_of_gone', dirs.current, 'ses_gone'],
    ['ses_excluded', dirs.excluded], ['ses_late', dirs.late], ['ses_reuse', dirs.former],
    ['ses_outside', dirs.outside], ['ses_outside_child', dirs.outside, 'ses_current'],
    ['ses_home', dirs.home], ['ses_via_alias', alias],
  ];
  const host = fakeHost(dirs.current), db = v2Database();
  opened.push(db);
  sessions.forEach(([id, directory, parent], index) => {
    // ses_reuse starts after the recorded move away from `former`; the others before the ledger's claims.
    const created = id === 'ses_reuse' ? Date.now() + 60_000 : 1_000 + index, title = `TITLE-${id}`;
    host.sessions.set(id, { id, title, projectID: 'p', ...(parent ? { parentID: parent } : {}),
      location: { directory }, time: { created, updated: created } } as Omit<SessionInfo, 'location'> & { location: { directory: string } });
    host.messageRows.set(id, [{ seq: 1, message: { id: `msg_${id}`, type: 'user', text: `TEXT-${id}`, time: { created } } as never }]);
    seedSession(db, id, { directory, parent, created, updated: created });
    db.run('UPDATE session_v2 SET title=? WHERE id=?', [title, id]);
    seedMessage(db, id, 1, 'user', { text: `TEXT-${id}` });
  });
  const state = {
    readDb: local, db: local, projectPath: dirs.current, federationDb: fed, federationReadDb: fed,
    sessionOwnership: new SessionOwnership({ projectPath: dirs.current, sourceKey: null, projectUuid: () => CURRENT,
      federation: () => fed, tenureExpected: () => fed !== null }),
    resolvedConfig: {},
    // The rule server.ts installs, with this project's folder as opened. The inline form is the bare activation rule,
    // kept so this file also runs against a build without the helper (the fails-on-base check).
    host: { sessionDirectoryAdmits: typeof projectRoots.sessionDirectoryAdmission === 'function'
      ? projectRoots.sessionDirectoryAdmission(policy, homes, [dirs.current])
      : (directory: string) => policy.refusal(directory) === null && !isUnsafeProjectLocation(directory, homes) },
  } as unknown as SAMSPluginState;
  const messages = spyOn(host.session, 'messages');
  const ops = sessionOperations(host, state, () => db);
  return { root, dirs: dirs as typeof dirs & { alias: string }, host, db, local, peerDb, fed, state, ops, policy, homes, sessions, messages };
}
type Home = ReturnType<typeof home>;

const ids = (rows: unknown) => (rows as Array<{ session_id: string }>).map(row => row.session_id).sort();
const folderOf = (w: Home, id: string) => w.sessions.find(([sid]) => sid === id)![1];
/** Every trace of a session in an answer: its ID, title, text or folder, in any spelling JSON may give the folder. */
const leaks = (answer: unknown, w: Home, id: string, withId = false) => {
  const text = JSON.stringify(answer), directory = folderOf(w, id);
  const traces = [`TITLE-${id}`, `TEXT-${id}`, directory, directory.replaceAll('\\', '/'), JSON.stringify(directory).slice(1, -1)];
  return [...traces, ...(withId ? [id] : [])].filter(value => text.includes(value));
};
const messageReads = (w: Home, id: string) => w.messages.mock.calls.filter(([input]) => input.sessionID === id).length;

async function expectRefused(w: Home, id: string) {
  // A refused session is answered exactly as an absent one, its ID aside, and its history is never read.
  const absent = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll('ses_absent', id));
  const readsBefore = messageReads(w, id);
  const answers = {
    read: [await w.ops.read({ session_id: id }), absent(await w.ops.read({ session_id: 'ses_absent' }))],
    info: [await w.ops.info({ session_id: id }), absent(await w.ops.info({ session_id: 'ses_absent' }))],
    hint: [await w.ops.homeHint(id), (await w.ops.homeHint('ses_absent'))?.replaceAll('ses_absent', id)],
  };
  for (const [tool, [answer, forAbsent]] of Object.entries(answers)) {
    expect({ tool, id, answer }).toEqual({ tool, id, answer: forAbsent });
    expect({ tool, id, leaks: leaks(answer, w, id) }).toEqual({ tool, id, leaks: [] });
  }
  expect({ id, messageReads: messageReads(w, id) - readsBefore }).toEqual({ id, messageReads: 0 });
}

async function expectAdmitted(w: Home, id: string) {
  const directory = folderOf(w, id);
  expect(await w.ops.read({ session_id: id })).toMatchObject([{ message_id: `msg_${id}`, content: `TEXT-${id}` }]);
  expect(await w.ops.info({ session_id: id })).toMatchObject({ session_id: id, title: `TITLE-${id}`, project_path: directory });
  expect(await w.ops.homeHint(id)).toBe(`Session home: ${directory}.`);
}

test('SAMS-02 workspace on: list all, read, info and hint reach the opt-in folders only, whatever the membership', async () => {
  const w = home({ workspace: true });
  const admitted = ['ses_current', 'ses_current_child', 'ses_kid_of_gone', 'ses_kid_of_outside', 'ses_open', 'ses_peer', 'ses_peer_child'];
  // ses_via_alias is recorded at a link from outside every root, which only the folder as resolved would admit.
  const refused = ['ses_excluded', 'ses_home', 'ses_late', 'ses_outside', 'ses_outside_child', 'ses_reuse', 'ses_via_alias'];
  const all = await w.ops.list({ project: 'all', limit: 200 });
  expect(ids(all)).toEqual(admitted);
  // Labels keep their attribution: a member by its own folder and tenure; a folder with no member stays unlabelled.
  const rows = Object.fromEntries((all as Array<{ session_id: string; project_name: string; parent_id?: string; origin: string }>)
    .map(row => [row.session_id, row]));
  expect(Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, row.project_name]))).toEqual({ ses_current: 'current',
    ses_current_child: 'current', ses_kid_of_gone: 'current', ses_kid_of_outside: 'current', ses_open: '', ses_peer: 'peer', ses_peer_child: 'peer' });
  // A parent is named only when it is in scope too.
  expect(rows.ses_current_child).toMatchObject({ origin: 'delegated', parent_id: 'ses_current' });
  expect(rows.ses_peer_child).toMatchObject({ origin: 'delegated', parent_id: 'ses_peer' });
  for (const id of ['ses_kid_of_outside', 'ses_kid_of_gone']) {
    expect(rows[id].origin).toBe('delegated');
    expect(rows[id]).not.toHaveProperty('parent_id');
    const info = await w.ops.info({ session_id: id }) as Record<string, unknown>;
    expect(info.origin).toBe('delegated');
    expect(info.parent_id).toBeUndefined();
  }
  for (const id of refused) expect(leaks(all, w, id, true)).toEqual([]);
  // The newest sessions are refused: the page is the newest admitted one, not an empty page.
  expect(ids(await w.ops.list({ project: 'all', limit: 1 }))).toEqual(['ses_kid_of_gone']);
  expect(ids(await w.ops.list({}))).toEqual(['ses_current', 'ses_current_child', 'ses_kid_of_gone', 'ses_kid_of_outside']);
  expect(ids(await w.ops.list({ project: 'peer' }))).toEqual(['ses_peer', 'ses_peer_child']);
  // The member excluded after it registered is refused by name too, with nothing about its sessions.
  const late = await w.ops.list({ project: LATE });
  expect(late).toMatchObject({ unavailable: true });
  expect(leaks(late, w, 'ses_late', true)).toEqual([]);
  for (const id of admitted) await expectAdmitted(w, id);
  for (const id of refused) await expectRefused(w, id);
});

test('SAMS-02 workspace off: every tool reaches this project only, and all means this project', async () => {
  const w = home({ workspace: false });
  const own = ['ses_current', 'ses_current_child', 'ses_kid_of_gone', 'ses_kid_of_outside'];
  expect(ids(await w.ops.list({ project: 'all', limit: 200 }))).toEqual(own);
  expect(ids(await w.ops.list({}))).toEqual(own);
  for (const id of own) await expectAdmitted(w, id);
  for (const id of ['ses_peer', 'ses_peer_child', 'ses_open', 'ses_excluded', 'ses_late', 'ses_reuse', 'ses_outside', 'ses_outside_child', 'ses_home', 'ses_via_alias'])
    await expectRefused(w, id);
});

test('SAMS-02 a certificate or a former folder never carries a session out of the opt-in', async () => {
  const w = home({ workspace: true });
  // ses_outside was certified here before the host moved it out of the roots; ses_home was certified by the peer.
  certifySession(w.local, 'ses_outside', directoryKey(w.dirs.current)!, STORE);
  certifySession(w.peerDb, 'ses_home', directoryKey(w.dirs.peer)!, STORE);
  expect(ids(await w.ops.list({}))).not.toContain('ses_outside');
  expect(ids(await w.ops.list({ project: 'peer' }))).toEqual(['ses_peer', 'ses_peer_child']);
  // ses_reuse is a later conversation in the folder the current project moved away from, which is now excluded.
  expect(ids(await w.ops.list({ project: 'all', limit: 200 }))).not.toContain('ses_reuse');
  for (const id of ['ses_outside', 'ses_home', 'ses_reuse']) await expectRefused(w, id);
});

test("SAMS-02 without a workspace, this project's certificate counts only in a catalog list and search accept", async () => {
  const w = home({ workspace: false });
  // ses_open's folder passes the opt-in but is not this project's: only a certificate here makes it this project's own.
  certifySession(w.local, 'ses_open', directoryKey(w.dirs.current)!, STORE);
  expect(ids(await w.ops.list({}))).toContain('ses_open');
  await expectAdmitted(w, 'ses_open');
  // The same row in a table of the wrong shape (not STRICT, no certificate-needs-source check) grants nothing.
  w.local.exec(`ALTER TABLE session_index_directories RENAME TO kept;
    CREATE TABLE session_index_directories (session_id TEXT PRIMARY KEY, directory_key TEXT, source_key TEXT);
    INSERT INTO session_index_directories SELECT * FROM kept; DROP TABLE kept;`);
  await expectRefused(w, 'ses_open');
});

test('SAMS-02 a lookup that fails before the scope is decided answers as an absent session, without the host text', async () => {
  const w = home({ workspace: true });
  const get = w.host.session.get;
  w.host.session.get = async input => {
    if (input.sessionID === 'ses_outside') throw new Error(`Path is not absolute: ${w.dirs.outside} TITLE-ses_outside`);
    return get(input);
  };
  await expectRefused(w, 'ses_outside');
  // An admitted session's later history failure is still reported.
  w.host.messageFailures.set('ses_current', new Error('MessageDecodeError: corrupt row'));
  expect(await w.ops.read({ session_id: 'ses_current' })).toMatchObject({ unavailable: true, reason: expect.stringContaining('corrupt row') });
});

test('SAMS-02 the host rule is the activation rule applied to a recorded folder, checked as recorded first', () => {
  const w = home({ workspace: true });
  const admits = projectRoots.sessionDirectoryAdmission(w.policy, w.homes, [w.dirs.current]);
  // Wherever no link is involved the rule is the activation rule.
  for (const [id, directory] of w.sessions.filter(([id]) => id !== 'ses_via_alias')) {
    const activation = w.policy.refusal(directory) === null && !isUnsafeProjectLocation(directory, w.homes);
    expect({ id, admitted: admits(directory) }).toEqual({ id, admitted: activation });
  }
  expect(admits(w.dirs.peer)).toBe(true);
  expect([w.dirs.excluded, w.dirs.former, w.dirs.late, w.dirs.outside, w.dirs.home].map(admits)).toEqual([false, false, false, false, false]);
  // A folder outside every root as recorded is refused without asking the filesystem.
  expect(w.policy.mayContain(w.dirs.outside)).toBe(false);
  expect(w.policy.mayContain(join(w.dirs.open, 'deeper'))).toBe(true);
  // A link from outside the roots: activation would admit it as resolved; the session rule does not, as recorded...
  expect(w.policy.refusal(w.dirs.alias)).toBeNull();
  expect(admits(w.dirs.alias)).toBe(false);
  // ...unless the link's path is a configured root, or it is this project's folder as opened.
  const aliased = projectRootsPolicy({ projectRoots: [join(w.root, 'roots'), w.dirs.alias], projectRootsExclude: [w.dirs.excluded] });
  expect(projectRoots.sessionDirectoryAdmission(aliased, w.homes)(w.dirs.alias)).toBe(true);
  expect(projectRoots.sessionDirectoryAdmission(w.policy, w.homes, [w.dirs.alias])(join(w.dirs.alias, 'sub'))).toBe(true);
  // An anchor only skips the disk-free step: the folder must still pass the activation rule as resolved.
  expect(projectRoots.sessionDirectoryAdmission(w.policy, w.homes, [w.dirs.outside])(w.dirs.outside)).toBe(false);
});