/**
 * Release item D: write one upgrade fixture from the build this runs on. Each SAMS release with a schema change
 * saves one (3.0.0 saves the first public one); upgrade.test.ts then upgrades every saved fixture to the tip.
 *
 * Run it at the release commit, from the package root, with `src` committed and clean:
 *   bun --no-env-file tests/upgrade/make-fixture.ts --label 3.0.0
 * It writes tests/upgrade/fixtures/<label>-s<schema>.db.br and <label>-s<schema>.json; commit both, unchanged. Never
 * edit or regenerate a saved fixture, and never make one from a real database: this script creates a new project
 * in a temporary folder, lets SAMS's own startup create and migrate its database, and fills it with made-up
 * content (seed.ts) through SAMS's own write paths.
 *
 * For an older build than this file's (a fixture made after the fact at an earlier commit), copy this folder's
 * make-fixture.ts, seed.ts and fixture-tools.ts into that commit's checkout and run it there with
 * `--out <this repository's tests/upgrade/fixtures>`; seed.ts feature-tests what that build lacks.
 *
 * Author: Partner-Opus 2026-11-20, SAMS release item D.
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { Activation } from '../../src/host/v2/activation.js';
import { capabilities } from '../../src/host/v2/capabilities.js';
import { initializePlugin, shutdownPlugin } from '../../src/plugin/index.js';
import { AttributedMockEmbeddingProvider } from '../fixtures/cp106-vectors.js';
import { loadExtensions } from '../../src/core/database.js';
import { seedUpgradeFixture } from './seed.js';
import { hasEmptySqliteFreelist, privacyFindings, rawPrivacyFindings, scrubPath, stampsOf, tableCounts } from './fixture-tools.js';

const argv = process.argv.slice(2);
const option = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
const label = option('--label');
if (!label || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error('usage: make-fixture.ts --label <release label> [--out <folder>]');
const out = resolve(option('--out') ?? join(import.meta.dir, 'fixtures'));
const repo = resolve(import.meta.dir, '..', '..');

const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['-C', repo, 'status', '--porcelain', '--', 'src'], { encoding: 'utf8' }).trim();
if (dirty) throw new Error(`src has uncommitted changes; a fixture must come from a committed build:\n${dirty}`);

// A new project in a temporary folder; HOME, configuration, data and model folders all inside it, so this run reads
// no real configuration and writes nowhere else.
const root = mkdtempSync(join(tmpdir(), 'sams-upgrade-fixture-'));
const project = join(root, 'project');
const environment: NodeJS.ProcessEnv = {};
for (const name of ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH', 'Path', 'OS']) {
  if (process.env[name]) environment[name] = process.env[name];
}
Object.assign(environment, {
  HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'local'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'share'), XDG_STATE_HOME: join(root, 'state'),
  XDG_CACHE_HOME: join(root, 'cache'), OPENCODE_CONFIG_DIR: join(root, 'config', 'opencode'),
  SAMS_MODELS_ROOT: join(root, 'models'), SAMS_BROKER_RUNTIME_DIR: join(root, 'broker'),
  TEMP: join(root, 'tmp'), TMP: join(root, 'tmp'), TMPDIR: join(root, 'tmp'),
});
for (const dir of [project, join(root, 'config', 'opencode'), join(root, 'tmp')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false, file_include_patterns: [], debug: false }));

try {
  // Attributed, as a real provider's vectors are (CP-stm-106): writes store vectors and their provenance.
  const provider = new AttributedMockEmbeddingProvider();
  const activation = new Activation(project);
  const host = capabilities(activation, () => {});
  const state = initializePlugin({ projectPath: project, environment, embeddingProvider: provider, host });
  activation.own(`runtime:${state.dbPath}`, () => shutdownPlugin(state));
  activation.register(() => state.fileWatcher?.stop());
  state.db!.exec('PRAGMA secure_delete=ON');
  const projectId = (state.db!.query("SELECT value FROM project_meta WHERE key = 'project_id'").get() as { value: string } | null)?.value ?? 'project';
  const seed = await seedUpgradeFixture(state.db!, projectId, project, provider);
  await activation.cleanup();

  mkdirSync(out, { recursive: true });
  const stamps = (() => { const db = new Database(state.dbPath, { readonly: true }); try { return stampsOf(db); } finally { db.close(); } })();
  const schema = stamps.at(-1)!.version;
  const base = `${label}-s${schema}`;
  const target = join(out, `${base}.db.br`);
  if (existsSync(target)) throw new Error(`${target} exists; saved fixtures are never replaced`);

  // Copy the closed project, scrub its rows, then rebuild into a new file. A shorter replacement in a SQL cell can
  // leave old path bytes in unallocated page space even when every live row passes the text screen.
  const copy = join(root, 'fixture.db');
  const publishable = join(root, 'publishable.db');
  function vacuumInto(db: Database, path: string): void {
    const statement = db.prepare('VACUUM INTO ?');
    try { statement.run(path); } finally { statement.finalize(); }
  }
  const source = new Database(state.dbPath);
  try { loadExtensions(source); vacuumInto(source, copy); } finally { source.close(true); }
  const fixture = new Database(copy);
  try {
    loadExtensions(fixture);
    fixture.exec('PRAGMA secure_delete=ON');
    const scrubbed = scrubPath(fixture, root);
    const findings = privacyFindings(fixture);
    if (findings.length) throw new Error(`row privacy screen failed: ${JSON.stringify(findings.map(({ table, column, pattern }) => ({ table, column, pattern })))}`);
    fixture.exec('PRAGMA journal_mode = DELETE');
    vacuumInto(fixture, publishable);
    console.log(`scrubbed ${scrubbed} cells`);
  } finally { fixture.close(true); }
  const raw = readFileSync(publishable);
  const pathKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'] as const;
  const generationPaths = [root, repo, tmpdir(), ...pathKeys.flatMap(key => [process.env[key] ?? '', environment[key] ?? ''])];
  const accountNames = [process.env.USERNAME ?? '', process.env.USER ?? ''];
  const rawFindings = rawPrivacyFindings(raw, generationPaths, accountNames);
  if (!hasEmptySqliteFreelist(raw) || rawFindings.length) throw new Error(`raw fixture privacy screen failed: ${JSON.stringify(rawFindings)}`);
  const compact = new Database(publishable, { readonly: true });
  const counts = (() => { try { loadExtensions(compact); return tableCounts(compact); } finally { compact.close(true); } })();
  const compressed = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } });
  writeFileSync(target, compressed);
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(out, `${base}.json`), JSON.stringify({
    label, schema, stamps, generated_from: commit, bun: Bun.version, generated_at: new Date().toISOString(),
    file: `${base}.db.br`, sha256: digest(compressed), database_sha256: digest(raw), database_bytes: raw.length,
    seed, tables: counts,
  }, null, 2) + '\n');
  console.log(`wrote ${target} (${compressed.length} bytes; database ${raw.length} bytes, schema ${schema}) from ${commit}`);
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* temporary folder; leave it */ }
}
