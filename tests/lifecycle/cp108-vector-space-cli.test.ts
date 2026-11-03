/** CP-stm-108 C21 (§12.5 S4): the `space` command script. Test databases and a temporary configuration root only. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { resolveConfigDetailed } from '../../src/plugin/config.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { defaultEmbeddingSelection } from '../../src/embedding/default-selection.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { createSpaceSwitchSupervisor, pinSpace, reconcileVectorConsumers, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import {
  COMMAND_AUTHORITY, computerSpaceSettings, NOT_AN_OUTAGE_REMEDY, parseVectorSpaceArgs, runVectorSpaceCli,
} from '../../scripts/vector-space.js';
import { addEntry, arrange, fake8b, migratedDb, Q, resolverFor } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
beforeEach(() => __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} }));
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
});
function root() { return mkdtempSync(join(tmpdir(), 'cp108-space-cli-')); }
/** A computer configuration root: {XDG_CONFIG_HOME}/opencode/sams.json, as the plugin reads it. */
function computer(values: Record<string, unknown> | null): NodeJS.ProcessEnv {
  const home = root(), dir = join(home, 'opencode');
  mkdirSync(dir, { recursive: true });
  if (values) writeFileSync(join(dir, 'sams.json'), JSON.stringify(values));
  return { XDG_CONFIG_HOME: home };
}
function project(dir = root()) {
  mkdirSync(join(dir, '.state'), { recursive: true });
  const path = join(dir, '.state', 'sams.db');
  const db = migratedDb(path); opened.push(db);
  addEntry(db, 'alpha entry'); addEntry(db, 'beta entry');
  return { db, path, dir };
}
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
  backstopFederation: { kind: 'none' }, ...over });
async function run(args: string[], environment: NodeJS.ProcessEnv = computer(null)) {
  const logs: string[] = [], errors: string[] = [];
  const log = spyOn(console, 'log').mockImplementation(value => { logs.push(String(value)); });
  const error = spyOn(console, 'error').mockImplementation(value => { errors.push(String(value)); });
  try {
    const code = await runVectorSpaceCli(args, environment);
    return { code, out: logs.length ? JSON.parse(logs.join('\n')) : null, err: errors.length ? JSON.parse(errors.join('\n')) : null };
  } finally { log.mockRestore(); error.mockRestore(); }
}

test('arguments: an explicit database, a reason for every change, status --all only over a named federation', () => {
  expect(() => parseVectorSpaceArgs(['status'])).toThrow('--db is required');
  for (const args of [['--db', '.env', 'status'], ['--db', 'opencode.db', 'status'], ['--db', 'x.db', 'pin', Q.label],
    ['--db', 'x.db', 'pin', '--reason', 'r'], ['--db', 'x.db', 'follow'], ['--db', 'x.db', 'rollback', '--reason', ' '],
    ['--db', 'x.db', 'status', '--reason', 'r'], ['status', '--all'], ['--db', 'x.db', 'status', '--all', '--federation', 'f.db'],
    ['--db', 'x.db', 'purge', '--reason', 'r'], ['--db', 'x.db', 'check'], ['--db', 'x.db', 'skip'],
    ['--db', 'x.db', 'follow', '--consumer', 'pieces', '--reason', 'r'], ['--db', 'x.db', 'pin', Q.label, '--all', '--reason', 'r']]) {
    expect(() => parseVectorSpaceArgs(args)).toThrow();
  }
  expect(parseVectorSpaceArgs(['--db', 'x.db', 'pin', Q.label, '--consumer', 'state', '--reason', 'r']))
    .toMatchObject({ command: 'pin', space: Q.label, consumers: ['state'], reason: 'r' });
  expect(parseVectorSpaceArgs(['status', '--all', '--federation', 'f.db'])).toMatchObject({ command: 'status', all: true });
});

test('the computer selection is read exactly as the plugin reads it, and without writing configuration', () => {
  for (const values of [{ embedding_gpu_space: Q.label, embedding_retired_spaces: [Q.spaceId] }, { embedding_gpu_space: 'not-a-space' },
    { embedding_broker_execution_provider: 'cpu' }, null]) {
    const environment = computer(values);
    const script = computerSpaceSettings(environment);
    expect(existsSync(join(environment.XDG_CONFIG_HOME!, 'opencode', 'sams.json'))).toBe(values !== null); // read-only: nothing created
    const plugin = resolveConfigDetailed(join(root(), 'project'), environment).config; // the plugin's own merge (may create a default file)
    expect(script).toEqual({ selection: { gpuSpace: plugin.embedding_gpu_space, retiredSpaces: plugin.embedding_retired_spaces },
      mode: plugin.embedding_mode! });
  }
  expect(computerSpaceSettings(computer({ embedding_gpu_space: Q.label })).selection.gpuSpace).toBe(Q.label);
  expect(computerSpaceSettings(computer({ embedding_gpu_space: 'not-a-space' })).selection.gpuSpace).toBe(defaultEmbeddingSelection(process.platform).gpuSpace);
});

test.skipIf(process.platform !== 'win32')('status is read-only and lists each consumer; a missing database is refused without creating one', async () => {
  const { db, path } = project();
  const before = JSON.stringify(db.query('SELECT * FROM vector_consumers').all());
  const result = await run(['--db', path, 'status'], computer({ embedding_gpu_space: Q.label }));
  expect(result.code).toBe(0);
  expect(result.out.this_computer).toEqual({ gpu_space: Q.label, retired_spaces: [], mode: 'gpu' });
  expect(result.out.consumers.entries).toEqual(['active nomic (its space is recorded with its first vector)', `pinned: no (follows this computer's selection: ${Q.label})`,
    'this computer selects the Qwen3-8B model; no move to it has started for these entries']);
  expect(JSON.stringify(db.query('SELECT * FROM vector_consumers').all())).toBe(before);
  const missing = await run(['--db', join(root(), 'absent.db'), 'status']);
  expect(missing.code).toBe(2);
  expect(missing.err.error).toContain('nothing was created');
});

test.skipIf(process.platform !== 'win32')('pin records intent only; the plugin\'s next reconcile with real servability creates the target (and only then)', async () => {
  const { db, path } = project();
  const result = await run(['--db', path, 'pin', Q.spaceId, '--consumer', 'state', '--reason', 'first project to the 8B, user decision']);
  expect(result.code).toBe(0);
  expect(result.out.results).toEqual([{ consumer: 'state', changed: ['pinned'] }]);
  expect(result.out).toMatchObject({ authority: COMMAND_AUTHORITY, note: NOT_AN_OUTAGE_REMEDY });
  expect(readVectorConsumer(db, 'state')).toMatchObject({ pinned_space: Q.spaceId, pin_reason: 'first project to the 8B, user decision', target_table: null });
  expect(readVectorConsumer(db, 'files')!.pinned_space).toBeNull();
  // Control first: a reconcile that still cannot serve the 8B creates nothing.
  expect(reconcileVectorConsumers(db, env({ canServe: () => false }))).toEqual({});
  expect(reconcileVectorConsumers(db, env())).toEqual({ state: ['create_target'] });
  expect(readVectorConsumer(db, 'state')!.target_space).toBe(Q.spaceId);
  // follow clears the pin (its reason is echoed, since no column keeps it); the nomic selection then parks the target.
  const follow = await run(['--db', path, 'follow', '--consumer', 'state', '--reason', 'back to the computer selection']);
  expect(follow.out).toMatchObject({ command: 'follow', reason: 'back to the computer selection', results: [{ consumer: 'state', changed: ['followed', 'park'] }] });
  expect(readVectorConsumer(db, 'state')).toMatchObject({ pinned_space: null, target_space: Q.spaceId });
  expect(readVectorConsumer(db, 'state')!.parked_at).not.toBeNull();
});

test('rollback swaps at once from the stored columns and pins; with nothing retained it is refused', async () => {
  const { db, path } = project();
  expect((await run(['--db', path, 'rollback', '--reason', 'nothing to roll back'])).out.results)
    .toEqual(['state', 'files', 'sessions'].map(consumer => ({ consumer, refused: 'nothing_retained' })));
  pinSpace(db, Q.spaceId, 'switch', env(), ['state']);
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect((await createSpaceSwitchSupervisor(db, env(), resolverFor(provider)).advance()).switched).toEqual(['state']);
  const result = await run(['--db', path, 'rollback', '--consumer', 'state', '--reason', 'user: the 8B made a search worse']);
  expect(result.code).toBe(0);
  expect(result.out.results).toEqual([{ consumer: 'state', changed: ['rolled_back'] }]);
  expect(result.out.consumers.entries[0]).toMatch(/^active nomic \(its space is recorded with its first vector\) since \S+$/);
  expect(readVectorConsumer(db, 'state')).toMatchObject({ active_table: 'vec_state_entries', retained_space: Q.spaceId,
    pin_reason: 'user: the 8B made a search worse' });
});

test('F2: the command has unknown federation context and performs no automatic retained-family backstop', async () => {
  for (const role of ['active', 'retained'] as const) {
    const { db, path } = project();
    arrange(db, 'state', role);
    db.exec("UPDATE vector_consumers SET retained_at='2000-01-01 00:00:00' WHERE consumer='state'");
    const before = readVectorConsumer(db, 'state')!;
    const result = await run(['--db', path, 'pin', before.active_space ?? NOMIC_GPU_SPACE_LABEL,
      '--consumer', 'state', '--reason', 'intent only, not automatic expiry']);
    expect(result.code).toBe(0);
    expect(readVectorConsumer(db, 'state')!.retained_table).toBe(before.retained_table);
    expect(result.out.results[0].changed).not.toContain('purge_retained');
  }
});

test('F2: the command also keeps an expired parked target instead of running its backstop', async () => {
  const { db, path } = project();
  const target = arrange(db, 'state', 'parked');
  db.exec("UPDATE vector_consumers SET parked_at='2000-01-01 00:00:00' WHERE consumer='state'");
  const result = await run(['--db', path, 'pin', NOMIC_GPU_SPACE_LABEL,
    '--consumer', 'state', '--reason', 'intent only, leave expiry to the plugin']);
  expect(result.code).toBe(0);
  expect(readVectorConsumer(db, 'state')!.target_table).toBe(target.lead);
  expect(result.out.results[0].changed).not.toContain('drop_target');
});

test('status --all reads every active registered project read-only, so rarely opened projects that lag are visible', async () => {
  const workspace = root(), fed = openFederation(workspace); opened.push(fed);
  const a = project(join(workspace, 'alpha')), b = project(join(workspace, 'beta'));
  registerProject(fed, '11111111-1111-4111-8111-111111111111', a.dir, 'alpha');
  registerProject(fed, '22222222-2222-4222-8222-222222222222', b.dir, 'beta');
  pinSpace(b.db, Q.spaceId, 'beta to the 8B', env(), ['state']);
  const result = await run(['status', '--all', '--federation', join(workspace, '.sams', 'federation.db')]);
  expect(result.code).toBe(0);
  const byName = Object.fromEntries(result.out.projects.map((p: any) => [p.project, p]));
  expect(byName.alpha.consumers.entries[0]).toBe('active nomic (its space is recorded with its first vector)');
  expect(byName.beta.consumers.entries.at(-1)).toMatch(/^pinned to Qwen3-Embedding-8B\/q8_0\/tq1@[0-9a-f]{16} since \S+ \("beta to the 8B"\)/);
});
