/**
 * Release item L, K-06 (design review 66ec0f37f): DTD/ACF conventions leave SAMS's public defaults; DTD keeps them
 * in its home sams.json. The binding condition: DTD's EFFECTIVE file scope, and so its scope fingerprint
 * (authority-map order included, src/files/scope.ts), must be unchanged, or every home re-plans.
 * The pins below were computed with base 6ca903df against a byte copy of DTD's daily-home sams.json taken
 * 2026-11-20 (evidence beside the item L report), with no project file and with state-model's project sams.json.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, DEV_REGISTRY_PROJECT_ID } from '../../src/constants.js';
import { FileScope } from '../../src/files/scope.js';
import { resolveConfigDetailed, CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { admitStoredSchemas } from '../../src/host/v2/admission.js';
import { setRemoteDatabaseAdmission } from '../../src/core/remote-admission.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { openFederation } from '../../src/core/federation.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

/** The file-scope keys of DTD's daily-home sams.json as of 2026-11-20 (the rest do not reach FileScope). */
const DTD_HOME = {
  file_include_patterns: ['**/*.md', '**/*.txt'],
  file_exclude_patterns: ['**/.git/**', '**/node_modules/**', '**/.state/**', '**/Artifacts_Data/**', '**/*.sams-export.md', '**/.env',
    'project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md', 'state-archive-index.md'],
  file_category_suffixes: { todo_registry: '.sams-registry', roadmap: '.sams-roadmap' },
  file_authority_patterns: {
    user_authored: ['_dev-registry/**', 'sams-roadmap/**', '**/*.sams-registry.*', '*.sams-registry.*', '**/*.sams-roadmap.*', '*.sams-roadmap.*'],
    sams_export: ['**/*.sams-export.*', '*.sams-export.*'],
  },
  file_index_code_extensions: [],
  federation_root: false,
};
/** The delta delivered for the home sams.json (state-model Artifacts_Agents/relay-files/
 *  2026-11-20T18-21_report_sams-release-l-file-index.home-sams-json-delta.json, and .home-sams-json.patch). */
const DELTA = {
  file_scope_exclude_patterns: ['**/tui-captures/**', '**/{evidence,oc-migrations}/**/runs/**/*.txt'],
  dev_registry: true,
};
const STATE_MODEL_PROJECT = { file_exclude_patterns: ['**/sams-spec-archive/**'], file_scope_exclude_patterns: ['**/sams-spec-archive/**'] };
/** Base 6ca903df, DTD home copy: no project file / state-model's project file. */
const BASE_HOME_FINGERPRINT = '6c12e7f3d65a325e14185f10ea4b3ef6c910f895242bc9acc66c2aca9b0fcb4b';
const BASE_STATE_MODEL_FINGERPRINT = '4cc09aea193c9ddb7a2abcb07b91fc765b1cbe77cc2d13f02ddcd2facf4f78f4';
/** Base 6ca903df's public defaults, frozen here so the effective sets can be compared member by member. */
const BASE_SCOPE_EXCLUDES = ['**/raw/**', '**/logs/**', '**/run-output/**', '**/captures/**', '**/screenshots/**', '**/tmp/**', '**/temp/**',
  '**/.cache/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/tui-captures/**',
  '**/{stdout,stderr,test-output,suite-output,run-output}.txt', '**/{stdout,stderr,test-output,suite-output,run-output}[-_.]*.txt',
  '**/*[-_.]{stdout,stderr,test-output,suite-output,run-output}.txt', '**/*[-_.]{stdout,stderr,test-output,suite-output,run-output}[-_.]*.txt',
  '**/{evidence,oc-migrations}/**/runs/**/*.txt'];

function resolveIn(home: object, project?: object) {
  const root = createIsolatedTestDir('k06-home-'), projectPath = createIsolatedTestDir('k06-project-');
  mkdirSync(join(root, 'opencode'), { recursive: true });
  writeFileSync(join(root, 'opencode', 'sams.json'), JSON.stringify(home));
  if (project) writeFileSync(join(projectPath, 'sams.json'), JSON.stringify(project));
  const environment = { XDG_CONFIG_HOME: root, OPENCODE_CONFIG_DIR: join(root, 'opencode') } as NodeJS.ProcessEnv;
  return resolveConfigDetailed(projectPath, environment, 'win32', { persist: false, homeOnlyPaths: true, sources: [], ignoredKeys: [] }).config;
}
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

describe('K-06 public defaults', () => {
  test('carry the generic safety exclusions and none of the DTD/ACF conventions', () => {
    expect(DEFAULT_FILE_EXCLUDE_PATTERNS).toEqual(['**/.git/**', '**/node_modules/**', '**/.state/**', '**/*.sams-export.md', '**/.env']);
    for (const name of ['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md', 'state-archive-index.md']) {
      expect(DEFAULT_FILE_EXCLUDE_PATTERNS).not.toContain(name);
    }
    expect(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS).not.toContain('**/tui-captures/**');
    expect(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS).not.toContain('**/{evidence,oc-migrations}/**/runs/**/*.txt');
    expect(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS).toEqual(BASE_SCOPE_EXCLUDES.filter(p => !p.includes('tui-captures') && !p.includes('oc-migrations')));
    expect(DEFAULT_FILE_AUTHORITY_PATTERNS.user_authored).not.toContain('_dev-registry/**');
    expect(DEFAULT_FILE_AUTHORITY_PATTERNS.user_authored).not.toContain('sams-roadmap/**');
    expect(Object.keys(DEFAULT_FILE_AUTHORITY_PATTERNS)).toEqual(['user_authored', 'sams_export']);
    expect(resolveIn({}).dev_registry).toBe(false);
  });
});

describe('K-06 DTD home delta keeps DTD\'s effective file scope and fingerprint', () => {
  test('home only: identical sets, authority order and fingerprint to base 6ca903df', () => {
    const scope = new FileScope(resolveIn({ ...DTD_HOME, ...DELTA }));
    expect(scope.fingerprint).toBe(BASE_HOME_FINGERPRINT);
    expect(sorted(scope.config.file_exclude_patterns)).toEqual(sorted(DTD_HOME.file_exclude_patterns));
    expect(sorted(scope.config.file_scope_exclude_patterns)).toEqual(sorted(BASE_SCOPE_EXCLUDES));
    expect(Object.entries(scope.config.file_authority_patterns)).toEqual(Object.entries(DTD_HOME.file_authority_patterns));
    expect(scope.config.file_include_patterns).toEqual(DTD_HOME.file_include_patterns);
    expect(scope.config.file_category_suffixes).toEqual(DTD_HOME.file_category_suffixes);
  });

  test('with state-model\'s own project sams.json: fingerprint unchanged too', () => {
    expect(new FileScope(resolveIn({ ...DTD_HOME, ...DELTA }, STATE_MODEL_PROJECT)).fingerprint).toBe(BASE_STATE_MODEL_FINGERPRINT);
  });

  test('control: without the delta the fingerprint changes (the delta is necessary, and the check discriminates)', () => {
    expect(new FileScope(resolveIn(DTD_HOME)).fingerprint).not.toBe(BASE_HOME_FINGERPRINT);
    // A project layer cannot stand in for the home's registry switch.
    expect(resolveIn(DTD_HOME, { dev_registry: true }).dev_registry).toBe(false);
    expect(resolveIn({ ...DTD_HOME, ...DELTA }).dev_registry).toBe(true);
  });
});

// Re-review MUST 4: v2 admission probed <root>/_dev-registry whatever the flag; under contained projectRoots an empty
// ordinary sibling of that name then refused the project (OUTSIDE_PROJECT_ROOTS) and v2 setup disabled it.
describe('K-06 v2 admission probes the registry only when enabled', () => {
  // admitStoredSchemas installs the process-wide remote-database admission. Remove it, or later files in the
  // same run (tests/write/cross-project.test.ts) open their targets through v2 admission and are refused.
  afterEach(() => { setRemoteDatabaseAdmission(); });
  test('contained roots: an empty _dev-registry sibling does not refuse the project while off; enabled, the probe still runs', () => {
    const ws = createIsolatedTestDir('k06-admit-'), project = join(ws, 'proj');
    mkdirSync(join(ws, '_dev-registry')); mkdirSync(project); openFederation(ws).close();
    const admitted: string[] = [];
    const contained = (path: string) => { // as v2's contained roots: only paths inside the project are admitted
      if (!path.startsWith(project)) throw new Error(`OUTSIDE_PROJECT_ROOTS: ${path}`);
      admitted.push(path);
    };
    const config = (devRegistry: boolean) => ({ ...CONFIG_DEFAULTS, federation_root: ws, backup_path: '', dev_registry: devRegistry });
    expect(() => admitStoredSchemas(project, config(false), {}, contained)).not.toThrow();
    expect(admitted).toEqual([join(project, '.state', 'sams.db')]);
    expect(() => admitStoredSchemas(project, config(true), {}, contained)).toThrow('OUTSIDE_PROJECT_ROOTS'); // control
  });
});

describe('K-06 registry pseudo-project is opt-in', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) shutdownPlugin(state); state = null; });
  const start = (projectPath: string, ws: string) => {
    state = initializePlugin({ projectPath, embeddingProvider: new MockEmbeddingProvider(),
      environment: { ...buildCurrentIsolatedChildEnvironment(), SAMS_WORKSPACE_ROOT: ws } });
    return state;
  };
  const registryRow = (ws: string) => {
    const db = new Database(join(ws, '.sams', 'federation.db'), { readonly: true });
    try { return db.query('SELECT id, path FROM projects WHERE id = ?').get(DEV_REGISTRY_PROJECT_ID); } finally { db.close(); }
  };
  const meta = (path: string) => {
    const db = new Database(join(path, '.state', 'sams.db'), { readonly: true });
    try { return Object.fromEntries(db.query<{ key: string; value: string }, []>('SELECT key, value FROM project_meta').all().map(r => [r.key, r.value])); }
    finally { db.close(); }
  };

  test('off by default: a workspace _dev-registry folder is neither given a database nor registered', () => {
    const ws = createIsolatedTestDir('k06-ws-'), registry = join(ws, '_dev-registry'), project = join(ws, 'proj');
    mkdirSync(registry); mkdirSync(project); openFederation(ws).close();
    start(project, ws);
    expect(existsSync(join(registry, '.state'))).toBe(false);
    expect(registryRow(ws)).toBeNull();
  });

  test('control: enabled, the same workspace registers the fixed identity as before', () => {
    const ws = createIsolatedTestDir('k06-ws-on-'), registry = join(ws, '_dev-registry'), project = join(ws, 'proj');
    mkdirSync(registry); mkdirSync(project); openFederation(ws).close();
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ dev_registry: true }));
    start(project, ws);
    expect(existsSync(join(registry, '.state', 'sams.db'))).toBe(true);
    expect(registryRow(ws)).toMatchObject({ id: DEV_REGISTRY_PROJECT_ID, path: registry });
  });

  test('off: a folder named _dev-registry opened as a project is an ordinary project with its own UUID', () => {
    const ws = createIsolatedTestDir('k06-ws-ordinary-'), registry = join(ws, '_dev-registry');
    mkdirSync(registry); openFederation(ws).close();
    start(registry, ws);
    const local = meta(registry);
    expect(local.project_uuid).toBeTruthy();
    expect(local.project_id).not.toBe(DEV_REGISTRY_PROJECT_ID);
    expect(registryRow(ws)).toBeNull();
  });

  // Review L-06.1: either stored shape of the fixed identity is refused as an ordinary registration while off.
  test('off: an existing registry database in either fixed-ID shape is not registered; on, both register as the registry', () => {
    for (const shape of ['marker', 'uuid', 'uuid-only'] as const) {
      const ws = createIsolatedTestDir(`k06-ws-${shape}-`), registry = join(ws, '_dev-registry');
      mkdirSync(registry); openFederation(ws).close();
      const toggle = (on: boolean) => writeFileSync(join(registry, 'sams.json'), JSON.stringify({ dev_registry: on }));
      const dropRow = () => { const f = new Database(join(ws, '.sams', 'federation.db'));
        try { f.query('DELETE FROM projects WHERE id = ?').run(DEV_REGISTRY_PROJECT_ID); } finally { f.close(); } };
      toggle(true); start(registry, ws); shutdownPlugin(state!); state = null; // the enabled registry writes the marker
      expect(registryRow(ws)).toMatchObject({ id: DEV_REGISTRY_PROJECT_ID });
      if (shape !== 'marker') {
        const local = new Database(join(registry, '.state', 'sams.db'));
        try {
          local.query("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('project_uuid', ?, datetime('now'))").run(DEV_REGISTRY_PROJECT_ID);
          // Re-review L-06.1: the UUID-only shape must not gain ordinary project_id/project_name defaults either.
          if (shape === 'uuid-only') local.query("DELETE FROM project_meta WHERE key IN ('project_id', 'project_name')").run();
        } finally { local.close(); }
      }
      dropRow();
      const identity = () => { const m = meta(registry); return { uuid: m.project_uuid, id: m.project_id, name: m.project_name }; };
      const before = identity();
      expect(shape === 'marker' ? before.id : before.uuid).toBe(DEV_REGISTRY_PROJECT_ID);
      if (shape === 'uuid-only') { expect(before.id).toBeUndefined(); expect(before.name).toBeUndefined(); }
      toggle(false); start(registry, ws); shutdownPlugin(state!); state = null;
      expect(registryRow(ws)).toBeNull();
      expect(identity()).toEqual(before); // identity bytes untouched; no ordinary UUID added
      toggle(true); start(registry, ws);
      expect(registryRow(ws)).toMatchObject({ id: DEV_REGISTRY_PROJECT_ID, path: registry });
      shutdownPlugin(state!); state = null;
    }
  });
});
