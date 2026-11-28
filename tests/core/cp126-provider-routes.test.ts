/**
 * CP-stm-126 v0.5.1: model-key aliases at phase 1's derivation. A host whose provider IDs changed between versions
 * records one model under its old key in imported sessions and its new key in native ones; the home's
 * `model_key_aliases` setting counts both under the new key, with the recorded key kept in `served_as`. Keys the setting
 * does not list are left exactly as served, and with no setting nothing is aliased.
 */
import { describe, expect, setSystemTime, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { derive } from '../../src/session/served-model.js';
import { NO_MODEL_KEY_ALIASES, routeModelKey, servedModelKey, type ModelKeyAliases } from '../../src/core/provider-routes.js';
import { executeAssessment } from '../../src/session/assessment.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { CONFIG_DEFAULTS, mergeModelKeyAliases, resolveConfig, unchainModelKeyAliases } from '../../src/plugin/config.js';
import { createCp126Db, fixtureReader, reply } from '../fixtures/cp126.js';

/** Eight pairs shaped like a provider rename: same model ID, new provider ID. */
const PAIRS: ModelKeyAliases = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'x']
  .map(id => [`oldprov/model-${id}`, `newprov/model-${id}`]));
const OLD = 'oldprov/model-x';
const NEW = 'newprov/model-x';
const UNLISTED = 'oldprov/model-x-high';
const scope = { kind: 'named' as const, session: 'ses_a' };

describe('CP-stm-126 v0.5.1 model-key aliases at derivation', () => {
  test('configured pairs alias exactly their recorded keys; with none, nothing is aliased', () => {
    expect(servedModelKey('oldprov', 'model-x', PAIRS)).toEqual({ key: NEW, servedAs: OLD });
    expect(servedModelKey('newprov', 'model-x', PAIRS)).toEqual({ key: NEW, servedAs: null });
    expect(routeModelKey(UNLISTED, PAIRS)).toBe(UNLISTED);
    expect(routeModelKey('otherprov/model-y', PAIRS)).toBe('otherprov/model-y');
    expect(routeModelKey(OLD, PAIRS)).toBe(NEW);
    expect(CONFIG_DEFAULTS.model_key_aliases).toEqual({});
    expect(servedModelKey('oldprov', 'model-x', NO_MODEL_KEY_ALIASES)).toEqual({ key: OLD, servedAs: null });
    expect(routeModelKey(OLD, CONFIG_DEFAULTS.model_key_aliases)).toBe(OLD);
    // Prototype names are not aliases.
    expect(routeModelKey('constructor', PAIRS)).toBe('constructor');
  });
  test('an imported session and a native session give the same key; only the imported one records served_as', () => {
    const imported = derive([reply('associate', OLD, 10)], scope, 'associate', 100, PAIRS);
    const native = derive([reply('associate', NEW, 10)], scope, 'associate', 100, PAIRS);
    expect(imported).toMatchObject({ basis: 'named', model: NEW, served_as: { [NEW]: [OLD] } });
    expect(native).toMatchObject({ basis: 'named', model: NEW });
    expect(native.served_as).toBeUndefined();
    const unaliased = derive([reply('associate', OLD, 10)], scope, 'associate', 100);
    expect(unaliased).toMatchObject({ basis: 'named', model: OLD });
    expect(unaliased.served_as).toBeUndefined();
  });
  test('one model under both provider IDs is one model (named); an unlisted second key, or no setting, is mixed', () => {
    expect(derive([reply('associate', OLD, 10), reply('associate', NEW, 20)], scope, 'associate', 100, PAIRS))
      .toMatchObject({ basis: 'named', model: NEW, models: { [NEW]: { messages: 2 } } });
    expect(derive([reply('associate', UNLISTED, 10), reply('associate', NEW, 20)], scope, 'associate', 100, PAIRS))
      .toMatchObject({ basis: 'mixed', model: null });
    expect(derive([reply('associate', OLD, 10), reply('associate', NEW, 20)], scope, 'associate', 100))
      .toMatchObject({ basis: 'mixed', model: null });
  });
  test('sams_assessment records the counted key for an imported session and keeps the served key in model_evidence', async () => {
    for (const [options, model, servedAs] of [[{ modelKeyAliases: PAIRS }, NEW, { [NEW]: [OLD] }], [{}, OLD, undefined]] as const) {
      const db = createCp126Db();
      const result = await executeAssessment(db, fixtureReader({ ses_a: [reply('associate-b', OLD, 5)] }),
        { action: 'record', assessments: [{ session_id: 'dir1', agent_id: 'associate-b', assessed_session_id: 'ses_a', quality_rating: 'high' }] },
        { session_id: 'sm', agent: 'state-manager', now: () => 1_000 }, options);
      expect(result.text).toBe(`row 1: associate-b · ${model} (named, 1 reply)`);
      const row = db.query('SELECT model, model_evidence FROM session_agents WHERE id = 1').get() as { model: string; model_evidence: string };
      expect(row.model).toBe(model);
      expect(JSON.parse(row.model_evidence).served_as).toEqual(servedAs);
      db.close();
    }
  });
});

describe('CP-stm-126 v0.5.1 model_key_aliases setting', () => {
  test('the home file configures the registered tool; a project file cannot add aliases in a contained home', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp126-aliases-'));
    try {
      const xdg = join(root, 'xdg'), project = join(root, 'project');
      for (const dir of [join(xdg, 'opencode'), project]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ model_key_aliases: PAIRS }));
      writeFileSync(join(project, 'sams.json'), JSON.stringify({ model_key_aliases: { 'otherprov/model-y': 'newprov/model-y' } }));
      const ignoredKeys: string[] = [], invalidEntries: string[] = [];
      const config = resolveConfig(project, { XDG_CONFIG_HOME: xdg }, { persist: false, homeOnlyPaths: true, sources: [], ignoredKeys, invalidEntries });
      expect(config.model_key_aliases).toEqual(PAIRS);
      expect(ignoredKeys).toEqual(['model_key_aliases']);
      expect(invalidEntries).toEqual([]);
      const db = createCp126Db();
      const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, federationDb: null, projectPath: project, sessionDb: null,
        resolvedConfig: config, hostSessionReader: fixtureReader({ ses_a: [reply('associate', OLD, Date.now() - 1000)] }),
        sessionManager: { getOrCreateSession: () => ({ context: { session_id: 'sm-session', agent_name: 'state-manager' } }) } } as never);
      expect(String(await tools.sams_assessment.execute({ action: 'record', assessments: [{ session_id: 'dir1', agent_id: 'associate',
        assessed_session_id: 'ses_a', quality_rating: 'high' }] } as never, {} as never))).toBe(`row 1: associate · ${NEW} (named, 1 reply)`);
      expect(JSON.parse((db.query('SELECT model_evidence FROM session_agents WHERE id = 1').get() as { model_evidence: string })
        .model_evidence).served_as).toEqual({ [NEW]: [OLD] });
      db.close();
      // Not contained: the project layer adds its pair to the home's.
      const open = resolveConfig(project, { XDG_CONFIG_HOME: xdg }, { persist: false });
      expect(open.model_key_aliases).toEqual({ ...PAIRS, 'otherprov/model-y': 'newprov/model-y' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('a row recorded before the setting keeps its key until a refresh, which re-derives it at its original cutoff', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp126-aliases-refresh-'));
    try {
      const xdg = join(root, 'xdg'), project = join(root, 'project');
      for (const dir of [join(xdg, 'opencode'), project]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ model_key_aliases: PAIRS }));
      const configured = resolveConfig(project, { XDG_CONFIG_HOME: xdg }, { persist: false, homeOnlyPaths: true, sources: [], ignoredKeys: [] });
      const db = createCp126Db();
      // A controlled clock: the refresh runs a minute after the record, and a reply of another model falls between them,
      // so a refresh that used its own time instead of the stored cutoff would read mixed.
      const RECORDED = Date.parse('2026-11-27T20:00:00.000Z');
      setSystemTime(new Date(RECORDED));
      const reader = fixtureReader({ ses_a: [reply('associate', OLD, RECORDED - 1000), reply('associate', 'otherprov/model-y', RECORDED + 30_000)] });
      const toolsWith = (resolvedConfig: typeof CONFIG_DEFAULTS) => createOpenCodeTools({ db, readDb: db, embeddingProvider: null,
        federationDb: null, projectPath: project, sessionDb: null, resolvedConfig, hostSessionReader: reader,
        sessionManager: { getOrCreateSession: () => ({ context: { session_id: 'sm-session', agent_name: 'state-manager' } }) } } as never);
      const row = () => db.query('SELECT model, model_basis, model_evidence, created_at FROM session_agents WHERE id = 1').get() as
        { model: string; model_basis: string; model_evidence: string; created_at: string };
      expect(String(await toolsWith(CONFIG_DEFAULTS).sams_assessment.execute({ action: 'record', assessments: [{ session_id: 'dir1',
        agent_id: 'associate', assessed_session_id: 'ses_a', quality_rating: 'high' }] } as never, {} as never)))
        .toBe(`row 1: associate · ${OLD} (named, 1 reply)`);
      const before = row();
      expect(JSON.parse(before.model_evidence).served_as).toBeUndefined();
      // Loading the setting rewrites nothing; a refresh (correct with id and reason only) re-derives the row.
      const tools = toolsWith(configured);
      expect(row()).toEqual(before);
      setSystemTime(new Date(RECORDED + 60_000));
      expect(String(await tools.sams_assessment.execute({ action: 'correct', id: 1, reason: 'aliases configured' } as never, {} as never)))
        .toContain(NEW);
      const after = row();
      const evidence = JSON.parse(after.model_evidence);
      expect(after).toMatchObject({ model: NEW, model_basis: 'named', created_at: before.created_at });
      expect(evidence.served_as).toEqual({ [NEW]: [OLD] });
      expect(evidence.as_of).toBe(RECORDED);
      expect(JSON.parse(before.model_evidence).as_of).toBe(RECORDED);
      db.close();
    } finally { setSystemTime(); rmSync(root, { recursive: true, force: true }); }
  });
  test('malformed entries are ignored with a message each and the other pairs apply; chains are removed once, on the merged map', () => {
    const notes: string[] = [];
    const merged = mergeModelKeyAliases({}, {
      [OLD]: NEW,
      'no-provider': 'newprov/model-y',
      'oldprov/model-z': 7,
      'oldprov/model-w': 'not a key',
      'oldprov/model-v': 'oldprov/model-v',
      'oldprov/model-u': 'midprov/model-u', 'midprov/model-u': 'newprov/model-u',
      'loopprov/model-s': 'loopprov/model-t', 'loopprov/model-t': 'loopprov/model-s',
    }, message => notes.push(message));
    expect(merged).toEqual({ [OLD]: NEW, 'oldprov/model-u': 'midprov/model-u', 'midprov/model-u': 'newprov/model-u',
      'loopprov/model-s': 'loopprov/model-t', 'loopprov/model-t': 'loopprov/model-s' });
    expect(notes).toEqual([
      'model_key_aliases: "no-provider" ignored: it is not a "provider/model" key',
      'model_key_aliases: "oldprov/model-z" ignored: its target is not a "provider/model" key',
      'model_key_aliases: "oldprov/model-w" ignored: its target is not a "provider/model" key',
      'model_key_aliases: "oldprov/model-v" ignored: it maps to itself',
    ]);
    const chains: string[] = [];
    expect(unchainModelKeyAliases(merged, (recorded, message) => chains.push(`${recorded} | ${message}`)))
      .toEqual({ [OLD]: NEW, 'midprov/model-u': 'newprov/model-u' });
    expect(chains).toEqual([
      'oldprov/model-u | model_key_aliases: "oldprov/model-u" ignored: its target "midprov/model-u" is itself aliased; aliases are not chained, so map "oldprov/model-u" to the final key',
      'loopprov/model-s | model_key_aliases: "loopprov/model-s" ignored: its target "loopprov/model-t" is itself aliased; aliases are not chained, so map "loopprov/model-s" to the final key',
      'loopprov/model-t | model_key_aliases: "loopprov/model-t" ignored: its target "loopprov/model-s" is itself aliased; aliases are not chained, so map "loopprov/model-t" to the final key',
    ]);
    expect(unchainModelKeyAliases(PAIRS)).toBe(PAIRS);
    const whole: string[] = [];
    expect(mergeModelKeyAliases(PAIRS, ['oldprov/model-x'], message => whole.push(message))).toBe(PAIRS);
    expect(whole).toEqual(['model_key_aliases: ignored: the value is not an object of "provider/model": "provider/model" pairs']);
    expect(mergeModelKeyAliases(PAIRS, undefined)).toBe(PAIRS);
  });
  test('a cycle split across layers loses every pair, each reported against the last file that declared it', () => {
    const root = mkdtempSync(join(tmpdir(), 'cp126-aliases-cycle-'));
    try {
      const xdg = join(root, 'xdg'), project = join(root, 'project');
      for (const dir of [join(xdg, 'opencode'), project]) mkdirSync(dir, { recursive: true });
      const home = join(xdg, 'opencode', 'sams.json'), local = join(project, 'sams.json');
      writeFileSync(home, JSON.stringify({ model_key_aliases: { [OLD]: NEW, 'a/m': 'b/m', 'b/m': 'c/m' } }));
      // The project repeats a/m's pair unchanged, so it, not the home file, supplies the pair that wins.
      writeFileSync(local, JSON.stringify({ model_key_aliases: { 'a/m': 'b/m', 'c/m': 'a/m' } }));
      const invalidEntries: string[] = [];
      const config = resolveConfig(project, { XDG_CONFIG_HOME: xdg }, { persist: false, sources: [], invalidEntries });
      expect(config.model_key_aliases).toEqual({ [OLD]: NEW });
      const chain = (key: string, target: string) =>
        `model_key_aliases: "${key}" ignored: its target "${target}" is itself aliased; aliases are not chained, so map "${key}" to the final key`;
      expect(invalidEntries).toEqual([`${local}: ${chain('a/m', 'b/m')}`, `${home}: ${chain('b/m', 'c/m')}`, `${local}: ${chain('c/m', 'a/m')}`]);
      // Without the project's pair nothing is chained but a -> b -> c, which loses its first link only.
      rmSync(local);
      expect(resolveConfig(project, { XDG_CONFIG_HOME: xdg }, { persist: false, sources: [] }).model_key_aliases)
        .toEqual({ [OLD]: NEW, 'b/m': 'c/m' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('resolution reports each ignored entry with its file once, though custom and global name the same file', () => {
    const root = mkdtempSync(join(tmpdir(), 'cp126-aliases-invalid-'));
    try {
      const xdg = join(root, 'xdg'), project = join(root, 'project');
      for (const dir of [join(xdg, 'opencode'), project]) mkdirSync(dir, { recursive: true });
      const file = join(xdg, 'opencode', 'sams.json');
      writeFileSync(file, JSON.stringify({ model_key_aliases: { [OLD]: NEW, 'no-provider': NEW } }));
      // On Windows the custom folder is the same folder spelled in another case.
      const custom = process.platform === 'win32' ? join(xdg, 'opencode').toUpperCase() : join(xdg, 'opencode');
      for (const environment of [{ XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: join(xdg, 'opencode') }, { XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: custom }]) {
        const invalidEntries: string[] = [];
        const config = resolveConfig(project, environment, { persist: false, sources: [], invalidEntries });
        expect(config.model_key_aliases).toEqual({ [OLD]: NEW });
        expect(invalidEntries).toEqual([`${file}: model_key_aliases: "no-provider" ignored: it is not a "provider/model" key`]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
