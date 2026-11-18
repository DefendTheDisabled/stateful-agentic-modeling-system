/**
 * CP-stm-107: stopped-service, existing-only boot-index prebuilder. Not a plugin entrypoint.
 * Both daily slots (opencode_main-v2-a AND -b, including the stale slot) must be stopped.
 * Other v2 services are reported, not blocked: their homes are contained outside production
 * project storage. CIM is only a preliminary guard; EVERY project DB must independently
 * admit an EXCLUSIVE SQLite transaction, including with --force-without-service-check.
 * No migrations, models, brokers, templates, checkpoints or journal-format changes.
 */
import { Database, type SQLQueryBindings, type Statement } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { ensureBootIndexes, type BootIndexResult } from '../core/boot-indexes.js';
import { projectRootsPolicy } from '../host/v2/project-roots.js';

const DTD = 'C:/ai-work/DTD';
const DEFAULT_HOME = `${DTD}/home`;
const DAILY_SLOTS = ['a', 'b'].map(slot => `${DTD}/opencode-pr/opencode_main-v2-${slot}`.toLowerCase());
const DEFAULT_EXCLUSIONS = ['test-home', 'oc-home', 'home'].map(name => `${DTD}/${name}`);

// Read-only seal of the schema-23 manifest. Importing migrations.ts would pull the
// embedding/write graph into this offline CLI. The focused test checks this seal
// against getMigrationManifest(); a future migration must explicitly requalify it.
export const BOOT_ADMISSION_MANIFEST = [
  'initial_schema', 'cp025_embedding_in_progress_status', 'project_files_fts_update_content_only',
  'state_entries_embedding_status', 'state_entries_embedding_status_check', 'cp042_utility_decay_twu_twem',
  'cp042_audit_modified_at_trigger_columns', 'cp050_effective_config_snapshot', 'cp052_fts_update_trigger_column_scope',
  'cp053_rename_executor_director_session', 'cp068_session_agents_partner_role', 'cp063_vector_attribution',
  'cp078_injection_log_carriers', 'cp087_search_observations', 'cp087_search_coverage',
  'cp094_session_index_directories', 'cp104_history_write_id', 'cp106_vector_provenance',
  'cp111_file_layout_scope', 'cp113_file_search_observations', 'cp108_vector_space_switch',
  'cp126_served_model_attribution', 'cp128_state_entry_links',
].map((name, i) => Object.freeze({ version: i + 1, name }));

export const BOOT_INDEX_HELP = `Usage: bun --no-env-file scripts/v2/ensure-boot-indexes.ts [options]

Build only additive boot indexes; never migrate, create a DB or alter state rows/stamps.
Run after the coordinated daily service STOP and before update/reopen.

  --list                       Discovery/stat only: no project DB opens, CIM or locks
  --db <path>                  Repeatable explicit override; REPLACES discovery/root policy
  --home <directory>           Home whose launch/current.json selects service-config/<slot>
  --federation <path>           Registry override (default C:/ai-work/DTD/.sams/federation.db)
  --root <directory>           Repeatable replacement for discovered-project roots
  --exclude <directory>        Repeatable replacement for discovered-project exclusions
  --force-without-service-check Explicitly bypass ONLY CIM/daily-service detection, NEVER SQLite locks
  --help                       Print help without config, CIM or DB access

Discovery reads EVERY registry row, including inactive registrations: v2 Locations may
still open their paths. The native store is <project>/.state/sams.db. Root filtering
uses the current SAMS native plugin options (built-in DTD/home exclusions if unavailable),
lexical boundaries first, then the native canonical/junction policy for project AND DB.
An explicit --db permits an authorized private copy outside those discovery roots;
flags select paths, not production-write authorization. Missing DB files are skipped.

CIM refuses serve --service under EITHER daily code slot opencode_main-v2-a or -b
(path boundaries, not similarly named siblings). Other service PIDs/code paths warn
only: their homes are separately contained. No process is stopped or controlled.
CIM failure is fail-closed unless explicitly forced. Each DB is opened existing-only,
busy_timeout=0, locking_mode=EXCLUSIVE BEFORE its first read, then BEGIN EXCLUSIVE.
Schema admission and all index builds share that handle/transaction. Any deferred
index rolls back ALL new indexes for that DB. Locks/statements close before the next.
SQLite's normal commit/close may maintain WAL; no explicit checkpoint is requested.
Output is JSON lines: policy, selection/reasons, per-DB time/results and totals.
Exit 0: ready/missing; 1: refusal/failure; 2: usage error.\n`;

export interface BootCliOptions {
  help: boolean; list: boolean; force: boolean; db: string[]; home: string;
  federation: string; roots?: string[]; exclusions?: string[];
}
class CliError extends Error {}
function fail(reason: string): never { throw new CliError(reason); }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const absolute = (path: string) => isAbsolute(path) && (process.platform !== 'win32' || !/^[/\\](?![/\\])/.test(path));

export function parseBootIndexArguments(args: readonly string[]): BootCliOptions {
  const result: BootCliOptions = { help: false, list: false, force: false, db: [], home: DEFAULT_HOME,
    federation: `${DTD}/.sams/federation.db` };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (['--help', '--list', '--force-without-service-check'].includes(flag)) {
      if (seen.has(flag)) fail('duplicate_option');
      seen.add(flag);
      if (flag === '--help') result.help = true;
      if (flag === '--list') result.list = true;
      if (flag === '--force-without-service-check') result.force = true;
      continue;
    }
    if (!['--db', '--home', '--federation', '--root', '--exclude'].includes(flag)) fail('unknown_option');
    const value = args[++i];
    if (!value || value.startsWith('-') || value.length > 4096 || /[\x00-\x1f]/u.test(value)
      || value === ':memory:' || /^file:/i.test(value)) fail('invalid_or_missing_path');
    if (flag !== '--db' && !absolute(value)) fail('absolute_path_required');
    if (process.platform === 'win32' && /:/.test(value.replace(/^[a-z]:/i, ''))) fail('invalid_path');
    if (['--home', '--federation'].includes(flag) && seen.has(flag)) fail('duplicate_option');
    seen.add(flag);
    if (flag === '--db') result.db.push(resolve(value));
    if (flag === '--home') result.home = value;
    if (flag === '--federation') result.federation = value;
    if (flag === '--root') (result.roots ??= []).push(value);
    if (flag === '--exclude') (result.exclusions ??= []).push(value);
  }
  return result;
}

/** JSONC comments/trailing commas are removed ONLY outside strings, never by eval/regex on strings. */
export function parseBootJsonc(text: string): unknown {
  let clean = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!, next = text[i + 1];
    if (quoted) {
      clean += ch;
      if (ch === '\\') clean += text[++i] ?? '';
      else if (ch === '"') quoted = false;
    } else if (ch === '"') { quoted = true; clean += ch; }
    else if (ch === '/' && next === '/') { while (i + 1 < text.length && text[i + 1] !== '\n') i++; clean += ' '; }
    else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      if (i >= text.length) fail('invalid_jsonc');
      i++; clean += ' ';
    } else clean += ch;
  }
  let json = ''; quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (quoted) {
      json += ch;
      if (ch === '\\') json += clean[++i] ?? '';
      else if (ch === '"') quoted = false;
    } else if (ch === '"') { quoted = true; json += ch; }
    else if (ch === ',') {
      let next = i + 1; while (/\s/u.test(clean[next] ?? '') && next < clean.length) next++;
      if (clean[next] !== '}' && clean[next] !== ']') json += ch;
    } else json += ch;
  }
  try { return JSON.parse(json.replace(/^\uFEFF/u, '')); } catch { return fail('invalid_jsonc'); }
}

export interface DiscoveryPolicy { roots: string[]; exclusions: string[]; source: string; warnings: string[] }
export function readBootDiscoveryPolicy(options: BootCliOptions, readText: (path: string) => string): DiscoveryPolicy {
  let roots = [DTD], exclusions = DEFAULT_EXCLUSIONS, source = 'built-in production defaults';
  const warnings: string[] = [];
  if (!options.roots || !options.exclusions) {
    try {
      const current = parseBootJsonc(readText(join(options.home, 'launch', 'current.json')));
      if (!object(current) || !['a', 'b'].includes(String(current.slot))) fail('invalid_slot');
      const configPath = join(options.home, 'service-config', String(current.slot), 'service.jsonc');
      const config = parseBootJsonc(readText(configPath));
      if (!object(config) || !Array.isArray(config.plugins)) fail('invalid_service_config');
      const candidates = config.plugins.filter((plugin: unknown) => object(plugin) && typeof plugin.package === 'string'
        && /(?:^|[/\\])sams(?:[/\\]|$)/i.test(plugin.package) && object(plugin.options));
      if (candidates.length !== 1) fail('ambiguous_sams_plugin');
      const nativeOptions = (candidates[0] as { options: Record<string, unknown> }).options;
      const paths = (value: unknown): string[] => {
        if (!Array.isArray(value) || !value.every(p => typeof p === 'string' && absolute(p))) fail('invalid_roots');
        return value as string[];
      };
      const loadedRoots = paths(nativeOptions.projectRoots);
      if (!Array.isArray(nativeOptions.projectRootsExclude)
        || !nativeOptions.projectRootsExclude.every(p => typeof p === 'string' && absolute(p))) fail('invalid_exclusions');
      roots = loadedRoots;
      exclusions = nativeOptions.projectRootsExclude as string[];
      source = configPath;
    } catch { warnings.push('current_service_config_unavailable_or_invalid; using built-in production defaults for unspecified options'); }
  }
  if (options.roots) roots = options.roots;
  if (options.exclusions) exclusions = options.exclusions;
  if (options.roots || options.exclusions) source += ' + explicit CLI root/exclusion overrides';
  return { roots, exclusions, source, warnings };
}

/** Windows argv quoting, including escaped quotes/backslash runs (not whitespace splitting). */
export function splitProcessCommandLine(command: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (/\s/u.test(command[i] ?? '') && i < command.length) i++;
    if (i === command.length) break;
    let value = '', quoted = false;
    while (i < command.length && (quoted || !/\s/u.test(command[i]!))) {
      let slashes = 0;
      while (command[i] === '\\') { slashes++; i++; }
      if (command[i] === '"') {
        value += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) value += '"'; else quoted = !quoted;
        i++;
      } else {
        value += '\\'.repeat(slashes);
        if (i < command.length) value += command[i++]!;
      }
    }
    if (quoted) fail('invalid_process_command_line');
    args.push(value);
  }
  return args;
}

export interface ServiceProcess { pid: number; name: string; codePath: string | null }
export interface ServiceInspection { ok: boolean; daily: ServiceProcess[]; other: ServiceProcess[] }
const UNKNOWN_INSPECTION = (): ServiceInspection => ({ ok: false, daily: [], other: [] });

/** Input is held in memory only; neither raw CIM data nor command lines enter output/errors/logs. */
export function classifyBootServices(value: unknown): ServiceInspection {
  if (!Array.isArray(value) || !value.length) return UNKNOWN_INSPECTION();
  const result: ServiceInspection = { ok: true, daily: [], other: [] };
  try {
    for (const row of value) {
      if (!object(row) || !Number.isInteger(row.ProcessId) || Number(row.ProcessId) < 0
        || typeof row.Name !== 'string' || !/^[^\x00-\x1f]{1,128}$/u.test(row.Name)) return UNKNOWN_INSPECTION();
      if (row.CommandLine === null || row.CommandLine === '') {
        // Protected OS processes often have null command lines. A hidden candidate runtime does not prove absence.
        if (/^(?:bun|node|opencode)(?:\.exe)?$/i.test(row.Name)) return UNKNOWN_INSPECTION();
        continue;
      }
      if (typeof row.CommandLine !== 'string') return UNKNOWN_INSPECTION();
      const args = splitProcessCommandLine(row.CommandLine);
      const serve = args.indexOf('serve');
      if (serve < 0 || !args.slice(serve + 1).includes('--service')) continue;
      const paths = args.map(arg => arg.replaceAll('\\', '/').toLowerCase());
      const daily = paths.some(path => DAILY_SLOTS.some(slot => path === slot || path.startsWith(`${slot}/`)));
      const codePath = args.slice(0, serve).find(arg => (win32.isAbsolute(arg) || isAbsolute(arg))
        && /[/\\]packages[/\\]cli[/\\]src[/\\]index\.[cm]?[jt]s$/i.test(arg));
      const processInfo = { pid: Number(row.ProcessId), name: row.Name,
        codePath: codePath && codePath.length <= 4096 && !/[\x00-\x1f]/u.test(codePath) ? codePath : null };
      (daily ? result.daily : result.other).push(processInfo);
    }
    return result;
  } catch { return UNKNOWN_INSPECTION(); }
}

export function inspectBootServices(): ServiceInspection {
  if (process.platform !== 'win32') return UNKNOWN_INSPECTION();
  try {
    const script = '$ErrorActionPreference="Stop"; $p=@(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine -ErrorAction Stop | Select-Object ProcessId,Name,CommandLine); ConvertTo-Json -InputObject $p -Compress';
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (result.status !== 0 || result.error) return UNKNOWN_INSPECTION();
    return classifyBootServices(JSON.parse(result.stdout.replace(/^\uFEFF/u, '')));
  } catch { return UNKNOWN_INSPECTION(); }
}

/** No timing/logging wrappers: statement ownership only, including Bun 1.3's evicted query cache. */
export class BootCliDatabase extends Database {
  readonly #statements = new Set<Statement>();
  override prepare(...args: unknown[]): any {
    const statement = (super.prepare as (...a: unknown[]) => Statement).apply(this, args);
    this.#statements.add(statement); return statement;
  }
  override query<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(
    sql: string,
  ): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>;
  override query(...args: unknown[]): any {
    const statement = (super.query as (...a: unknown[]) => Statement).apply(this, args);
    this.#statements.add(statement); return statement;
  }
  override close(throwOnError?: boolean): void {
    for (const statement of this.#statements) if (!(statement as { isFinalized?: boolean }).isFinalized) statement.finalize();
    this.#statements.clear(); super.close(throwOnError);
  }
}

export interface BootCliRuntime {
  inspectServices(): ServiceInspection;
  readText(path: string): string;
  open(path: string, kind: 'registry' | 'project'): Database;
  stat(path: string): { isFile(): boolean };
  now(): number;
  out(line: string): void;
  err(line: string): void;
}
function defaultRuntime(): BootCliRuntime {
  return { inspectServices: inspectBootServices, readText: path => readFileSync(path, 'utf8'),
    open: (path, kind) => new BootCliDatabase(path, kind === 'registry' ? { readonly: true, create: false } : { create: false, readwrite: true }),
    stat: statSync, now: () => performance.now(),
    out: line => { process.stdout.write(`${line}\n`); }, err: line => { process.stderr.write(`${line}\n`); } };
}
const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const within = (root: string, target: string) => {
  const rel = relative(pathKey(root), pathKey(target));
  return rel === '' || rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
};
const errorCode = (error: unknown): string => {
  if (error instanceof CliError) return error.message;
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^(SQLITE_[A-Z_]+|E[A-Z]+)$/u.test(code) ? code : 'operation_failed';
};

export interface BootTarget { path: string; project?: string; status: 'selected' | 'filtered'; reason?: string }
export function discoverBootTargets(options: BootCliOptions, policy: DiscoveryPolicy, runtime: BootCliRuntime): BootTarget[] {
  const guard = projectRootsPolicy({ projectRoots: policy.roots, projectRootsExclude: policy.exclusions });
  if (guard.invalid) fail('invalid_root_policy');
  const registry = runtime.open(options.federation, 'registry');
  let registrations: { path: string }[];
  try {
    registry.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0');
    const stmt = registry.prepare('SELECT path FROM projects ORDER BY path');
    try { registrations = stmt.all() as { path: string }[]; } finally { stmt.finalize(); }
  } finally { registry.close(); }
  const targets: BootTarget[] = [];
  const seen = new Set<string>();
  for (const row of registrations) {
    if (typeof row.path !== 'string' || !absolute(row.path)) {
      targets.push({ path: '(invalid registration path)', status: 'filtered', reason: 'invalid_project_path' }); continue;
    }
    const project = resolve(row.path), path = join(project, '.state', 'sams.db');
    const key = pathKey(path); if (seen.has(key)) continue; seen.add(key);
    // Never realpath/stat an obviously outside registry path, including prefix siblings.
    if (!policy.roots.some(root => within(root, project)) || policy.exclusions.some(root => within(root, project))) {
      targets.push({ path, project, status: 'filtered', reason: 'lexical_root_policy' }); continue;
    }
    if (!guard.allows(project) || !guard.allows(path)) {
      targets.push({ path, project, status: 'filtered', reason: 'canonical_root_policy' }); continue;
    }
    targets.push({ path, project, status: 'selected' });
  }
  return targets;
}

/** Like v2 admission: every recorded stamp must match the known manifest; no migration runner/import. */
export function admitBootSchema(db: Database): void {
  const known = new Map(BOOT_ADMISSION_MANIFEST.map(row => [row.version, row.name]));
  const stamps = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version');
  try {
    const rows = stamps.all() as { version: number; name: string }[];
    if (!rows.length) fail('not_a_stamped_sams_database');
    if (rows.some(row => known.get(row.version) !== row.name)) fail('unknown_or_newer_sams_schema');
  } finally { stamps.finalize(); }
  for (const table of ['project_files', 'state_entries']) {
    const stmt = db.prepare(`SELECT embedding_status FROM ${table} LIMIT 0`);
    try { stmt.all(); } finally { stmt.finalize(); }
  }
}

export interface BootBuildResult {
  path: string; status: 'ready' | 'missing' | 'refused' | 'rolled_back' | 'failed';
  durationMs: number; indexes: Array<BootIndexResult & { persisted?: boolean }>; reason?: string;
}

export function buildBootTarget(path: string, runtime: BootCliRuntime): BootBuildResult {
  const started = runtime.now();
  const result: BootBuildResult = { path, status: 'refused', durationMs: 0, indexes: [] };
  let db: Database | undefined, stage = 'stat';
  try {
    try { if (!runtime.stat(path).isFile()) fail('not_a_database_file'); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(errorCode(error))) { result.status = 'missing'; return result; }
      throw error;
    }
    stage = 'open'; db = runtime.open(path, 'project');
    // Must precede ANY schema read: WAL EXCLUSIVE mode then really excludes idle readers too.
    stage = 'exclusive_probe';
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    stage = 'schema_admission'; admitBootSchema(db);
    stage = 'indexes';
    result.indexes = ensureBootIndexes(db).map(row => ({ name: row.name, status: row.status,
      ...(row.reason ? { reason: ['busy', 'readonly'].includes(row.reason) ? row.reason : 'index_build_failed' } : {}) }));
    if (!result.indexes.length || result.indexes.some(row => row.status === 'deferred')) {
      db.exec('ROLLBACK'); result.status = 'rolled_back'; result.reason = 'index_build_deferred';
      result.indexes = result.indexes.map(row => ({ ...row, persisted: row.status === 'skipped' }));
    } else {
      stage = 'commit'; db.exec('COMMIT'); result.status = 'ready';
      result.indexes = result.indexes.map(row => ({ ...row, persisted: true }));
    }
  } catch (error) {
    result.status = stage === 'indexes' || stage === 'commit' ? 'failed' : 'refused';
    result.reason = `${stage}:${errorCode(error)}`;
    result.indexes = result.indexes.map(row => ({ ...row, persisted: row.status === 'skipped' }));
  } finally {
    if (db) {
      try { if (db.inTransaction) db.exec('ROLLBACK'); }
      catch { result.status = 'failed'; result.reason = 'rollback_failed'; }
      try { db.close(true); }
      catch { result.status = 'failed'; result.reason = 'close_failed'; }
    }
    result.durationMs = Math.max(0, Math.round(runtime.now() - started));
  }
  return result;
}

export function runEnsureBootIndexesCli(args: readonly string[], overrides: Partial<BootCliRuntime> = {}): number {
  const runtime = { ...defaultRuntime(), ...overrides };
  let options: BootCliOptions;
  try { options = parseBootIndexArguments(args); }
  catch (error) { runtime.err(`Usage error: ${errorCode(error)}. Use --help.`); return 2; }
  if (options.help) { runtime.out(BOOT_INDEX_HELP); return 0; }
  const started = runtime.now();
  const emit = (record: Record<string, unknown>) => runtime.out(JSON.stringify(record));
  const totals = { ready: 0, missing: 0, refused: 0, rolledBack: 0, failed: 0, filtered: 0, listed: 0, created: 0, skipped: 0 };
  const finish = (code: number) => { emit({ type: 'total', ...totals, durationMs: Math.max(0, Math.round(runtime.now() - started)), exitCode: code }); return code; };
  const serviceGate = (): boolean => {
    let inspection: ServiceInspection;
    try { inspection = runtime.inspectServices(); } catch { inspection = UNKNOWN_INSPECTION(); }
    for (const process of inspection.other.slice(0, 64)) emit({ type: 'warning', reason: 'other_contained_service', ...process });
    if (!inspection.ok || inspection.daily.length) {
      emit({ type: 'refusal', reason: inspection.ok ? 'daily_service_running_stop_both_slots' : 'cim_unavailable_or_invalid',
        processes: inspection.daily.slice(0, 64).map(({ pid, name }) => ({ pid, name })) });
      return false;
    }
    return true;
  };
  // Initial refusal means NOTHING is opened, not even discovery. Repeat immediately before each project.
  if (!options.list && !options.force && !serviceGate()) { totals.refused++; return finish(1); }
  if (!options.list && options.force) emit({ type: 'warning', reason: 'service_check_explicitly_bypassed; SQLite exclusivity is still mandatory' });
  try {
    let policy: DiscoveryPolicy | undefined;
    let targets: BootTarget[];
    if (options.db.length) {
      emit({ type: 'policy', source: 'explicit --db override; federation and discovery roots not consulted' });
      targets = [...new Map(options.db.map(path => [pathKey(path), { path, status: 'selected' as const }])).values()];
    } else {
      policy = readBootDiscoveryPolicy(options, runtime.readText);
      emit({ type: 'policy', ...policy, federation: options.federation, selection: 'all registrations, including inactive; native .state/sams.db' });
      targets = discoverBootTargets(options, policy, runtime);
    }
    for (const target of targets) {
      if (target.status === 'filtered') { totals.filtered++; emit({ type: 'selection', ...target }); continue; }
      if (options.list) {
        try {
          if (!runtime.stat(target.path).isFile()) fail('not_a_database_file');
          const resolved = realpathSync.native(target.path);
          emit({ type: 'selection', ...target, resolved, status: 'listed' }); totals.listed++;
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes(errorCode(error))) { emit({ type: 'selection', ...target, status: 'missing' }); totals.missing++; }
          else { emit({ type: 'selection', ...target, status: 'refused', reason: errorCode(error) }); totals.refused++; }
        }
        continue;
      }
      if (!options.force && !serviceGate()) { totals.refused++; return finish(1); }
      if (policy) {
        const guard = projectRootsPolicy({ projectRoots: policy.roots, projectRootsExclude: policy.exclusions });
        if (!guard.allows(target.path) || target.project && !guard.allows(target.project)) {
          emit({ type: 'database', path: target.path, status: 'refused', reason: 'root_policy_changed', durationMs: 0, indexes: [] });
          totals.refused++; continue;
        }
      }
      const result = buildBootTarget(target.path, runtime);
      emit({ type: 'database', ...result });
      if (result.status === 'rolled_back') totals.rolledBack++; else totals[result.status]++;
      for (const index of result.indexes) {
        if (index.persisted && index.status === 'created') totals.created++;
        if (index.status === 'skipped') totals.skipped++;
      }
      // A failed close is not evidence of released statements/locks. Never advance
      // to another DB when this handle's lifetime could still be unresolved.
      if (result.reason === 'close_failed' || result.reason === 'rollback_failed') return finish(1);
    }
    return finish(totals.refused || totals.failed || totals.rolledBack ? 1 : 0);
  } catch (error) {
    totals.failed++; emit({ type: 'failure', reason: errorCode(error) }); return finish(1);
  }
}
