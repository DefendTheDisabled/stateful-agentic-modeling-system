import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { BOOT_ADMISSION_MANIFEST, BootCliDatabase, buildBootTarget, classifyBootServices, discoverBootTargets,
  inspectBootServices, parseBootIndexArguments, parseBootJsonc, readBootDiscoveryPolicy, runEnsureBootIndexesCli,
  splitProcessCommandLine, type BootCliRuntime, type DiscoveryPolicy, type ServiceInspection } from '../../src/cli/ensure-boot-indexes.js';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const clear = (): ServiceInspection => ({ ok: true, daily: [], other: [] });
const blocked = (): ServiceInspection => ({ ok: true, daily: [{ pid: 101, name: 'bun.exe', codePath: null }], other: [] });
const slot = (letter = 'a') => `C:\\ai-work\\DTD\\opencode-pr\\opencode_main-v2-${letter}\\packages\\cli\\src\\index.ts`;
const processRow = (CommandLine: string | null, ProcessId = 101, Name = 'bun.exe') => ({ ProcessId, Name, CommandLine });

function fixture(wal = false): string {
  const path = join(createIsolatedTestDir('cp107-boot-cli-'), 'sams.db');
  const db = new Database(path);
  try {
    if (wal) db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT,checksum TEXT);
      CREATE TABLE project_files(id INTEGER PRIMARY KEY,file_id INTEGER,chunk_index INTEGER,chunk_content TEXT,
        embedding_status TEXT,source_start_utf16 INTEGER,source_end_utf16 INTEGER,line_start INTEGER,line_end INTEGER,
        section_key TEXT,section_hash TEXT,section_heading TEXT);
      CREATE TABLE state_entries(id INTEGER PRIMARY KEY,content TEXT,embedding_status TEXT,links TEXT);
      CREATE TABLE project_meta(key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO project_files VALUES(1,1,0,'kept file','in_progress',0,9,1,1,'key','hash','heading');
      INSERT INTO state_entries VALUES(1,'kept state','failed',NULL);
      INSERT INTO project_meta VALUES('cursor','frozen'),('session_count','17');`);
    const stamp = db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)');
    try { for (const row of BOOT_ADMISSION_MANIFEST) stamp.run(row.version, row.name, 'frozen', 'same'); }
    finally { stamp.finalize(); }
  } finally { db.close(true); }
  return path;
}

function runtime(overrides: Partial<BootCliRuntime> = {}): BootCliRuntime {
  return { inspectServices: clear, readText: path => readFileSync(path, 'utf8'),
    open: (path, kind) => new BootCliDatabase(path, kind === 'registry' ? { create: false, readonly: true } : { create: false, readwrite: true }),
    stat: statSync, now: () => performance.now(), out: () => {}, err: () => {}, ...overrides };
}
function invoke(args: string[], overrides: Partial<BootCliRuntime> = {}) {
  const stdout: string[] = [], stderr: string[] = [];
  const code = runEnsureBootIndexesCli(args, { ...runtime(overrides), out: line => { stdout.push(line); }, err: line => { stderr.push(line); } });
  return { code, stdout, stderr, records: () => stdout.map(line => JSON.parse(line)) as any[] };
}
function inspect<T>(path: string, action: (db: BootCliDatabase) => T): T {
  const db = new BootCliDatabase(path, { readonly: true });
  try { return action(db); } finally { db.close(true); }
}
const sourceRows = (path: string) => inspect(path, db => ['state_entries', 'project_files', 'project_meta', 'schema_migrations']
  .map(table => db.query(`SELECT * FROM ${table} ORDER BY 1`).all()));
const indexes = (path: string) => inspect(path, db => db.query<{ name: string }, []>(
  "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name));

describe('CP-stm-107 offline boot CLI admission and lifetime', () => {
  test('read-only manifest seal matches the actual migration manifest without importing its graph in the CLI', () => {
    expect(BOOT_ADMISSION_MANIFEST).toEqual([...getMigrationManifest()]);
    expect(Math.max(...BOOT_ADMISSION_MANIFEST.map(row => row.version))).toBe(23);
  });

  test('creates generically, skips on re-entry, preserves every fixture row/stamp and journal format', () => {
    const path = fixture(true), before = sourceRows(path);
    const first = invoke(['--db', path, '--force-without-service-check']);
    expect(first.code).toBe(0);
    const built = first.records().find(row => row.type === 'database');
    expect(built.status).toBe('ready');
    expect(built.indexes.length).toBeGreaterThan(0);
    expect(built.indexes.every((row: any) => row.status === 'created' && row.persisted)).toBe(true);
    expect(indexes(path)).toEqual(built.indexes.map((row: any) => row.name).sort());
    expect(built.durationMs).toBeGreaterThanOrEqual(0);
    const second = invoke(['--db', path, '--force-without-service-check']);
    expect(second.code).toBe(0);
    expect(second.records().find(row => row.type === 'database').indexes.every((row: any) => row.status === 'skipped')).toBe(true);
    expect(second.records().at(-1).created).toBe(0);
    expect(sourceRows(path)).toEqual(before);
    expect(inspect(path, db => db.query('PRAGMA journal_mode').get())).toEqual({ journal_mode: 'wal' });
  });

  test('missing and mistyped explicit targets never create files, including a disappearing-file open race', () => {
    const path = join(createIsolatedTestDir('cp107-boot-missing-'), 'typo.db');
    const result = invoke(['--db', path, '--force-without-service-check']);
    expect(result.code).toBe(0);
    expect(result.records().at(-1).missing).toBe(1);
    expect(existsSync(path)).toBe(false);
    const race = buildBootTarget(path, runtime({ stat: () => ({ isFile: () => true }) }));
    expect(race.status).toBe('refused');
    expect(existsSync(path)).toBe(false);
  });

  test.each(['newer', 'foreign-name', 'unstamped', 'unrelated'] as const)('refuses %s schemas before DDL', kind => {
    const path = fixture();
    const db = new BootCliDatabase(path, { readwrite: true, create: false });
    try {
      if (kind === 'newer') db.exec("INSERT INTO schema_migrations VALUES(24,'future',NULL,NULL)");
      if (kind === 'foreign-name') db.exec("UPDATE schema_migrations SET name='foreign' WHERE version=23");
      if (kind === 'unstamped') db.exec('DELETE FROM schema_migrations');
      if (kind === 'unrelated') db.exec('DROP TABLE schema_migrations');
    } finally { db.close(true); }
    const before = sourceRowsForAvailable(path);
    const result = invoke(['--db', path, '--force-without-service-check']);
    expect(result.code).toBe(1);
    expect(result.records().find(row => row.type === 'database').status).toBe('refused');
    expect(indexes(path)).toEqual([]);
    expect(sourceRowsForAvailable(path)).toEqual(before);
  });

  test.each(['native-readonly', 'query-only'] as const)('refuses or rolls back %s without row/stamp changes', kind => {
    const path = fixture(), before = sourceRows(path);
    const result = invoke(['--db', path, '--force-without-service-check'], { open: () => {
      const db = new BootCliDatabase(path, kind === 'native-readonly' ? { readonly: true } : { readwrite: true, create: false });
      if (kind === 'query-only') db.exec('PRAGMA query_only=ON');
      return db;
    } });
    expect(result.code).toBe(1);
    expect(['refused', 'rolled_back']).toContain(result.records().find(row => row.type === 'database').status);
    expect(indexes(path)).toEqual([]);
    expect(sourceRows(path)).toEqual(before);
  });

  test('all newly created indexes roll back if a later index defers, with honest non-persisted results', () => {
    const path = fixture(), before = sourceRows(path);
    let indexStatements = 0;
    const result = invoke(['--db', path, '--force-without-service-check'], { open: () => {
      const db = new BootCliDatabase(path, { readwrite: true, create: false });
      const exec = db.exec.bind(db);
      db.exec = ((sql: string) => {
        if (/^CREATE INDEX/i.test(sql) && ++indexStatements === 2) throw Object.assign(new Error('not printed SECRET'), { code: 'SQLITE_BUSY' });
        return exec(sql);
      }) as typeof db.exec;
      return db;
    } });
    expect(result.code).toBe(1);
    const outcome = result.records().find(row => row.type === 'database');
    expect(outcome.status).toBe('rolled_back');
    expect(outcome.indexes.some((row: any) => row.status === 'created' && row.persisted === false)).toBe(true);
    expect(outcome.indexes.some((row: any) => row.status === 'deferred')).toBe(true);
    expect(result.records().at(-1).created).toBe(0);
    expect(indexes(path)).toEqual([]);
    expect(sourceRows(path)).toEqual(before);
    expect(result.stdout.join('')).not.toContain('SECRET');
  });

  test('commit failure rolls back; close failure after commit reports persisted indexes and stops the batch', () => {
    const failed = fixture();
    const commit = invoke(['--db', failed, '--force-without-service-check'], { open: () => {
      const db = new BootCliDatabase(failed, { readwrite: true, create: false });
      const exec = db.exec.bind(db);
      db.exec = ((sql: string) => { if (sql === 'COMMIT') throw new Error('commit failure'); return exec(sql); }) as typeof db.exec;
      return db;
    } });
    expect(commit.code).toBe(1); expect(indexes(failed)).toEqual([]);
    expect(commit.records().find(row => row.type === 'database').indexes.every((row: any) => !row.persisted)).toBe(true);
    const a = fixture(), b = fixture(); let opens = 0;
    const close = invoke(['--db', a, '--db', b, '--force-without-service-check'], { open: path => {
      opens++;
      const db = new BootCliDatabase(path, { readwrite: true, create: false });
      const close = db.close.bind(db);
      db.close = () => { close(true); throw new Error('close failure'); };
      return db;
    } });
    expect(close.code).toBe(1); expect(opens).toBe(1);
    const outcome = close.records().find(row => row.type === 'database');
    expect(outcome.status).toBe('failed'); expect(outcome.reason).toBe('close_failed');
    expect(outcome.indexes.every((row: any) => row.persisted)).toBe(true);
    expect(indexes(a).length).toBeGreaterThan(0); expect(indexes(b)).toEqual([]);
  });

  test('lock and all statements are closed before the next DB opens, including >20 query texts on Bun 1.3', () => {
    const a = fixture(true), b = fixture(true);
    let previous: BootCliDatabase | undefined, previousPath: string | undefined;
    const result = invoke(['--db', a, '--db', b, '--force-without-service-check'], { open: (path, kind) => {
      expect(kind).toBe('project');
      if (previous) {
        expect(() => previous!.query('SELECT 1').get()).toThrow();
        const probe = new BootCliDatabase(previousPath!, { readwrite: true, create: false });
        try { probe.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK'); }
        finally { probe.close(true); }
      }
      const db = new BootCliDatabase(path, { readwrite: true, create: false });
      // Instrument after the mandatory BEGIN: no early read is introduced by this seam.
      const exec = db.exec.bind(db);
      db.exec = ((sql: string) => {
        const result = exec(sql);
        if (sql.includes('BEGIN EXCLUSIVE')) for (let i = 0; i < 30; i++) db.query(`SELECT ${i}`).get();
        return result;
      }) as typeof db.exec;
      previous = db; previousPath = path; return db;
    } });
    expect(result.code).toBe(0);
    expect(result.records().at(-1).ready).toBe(2);
  });
});

function sourceRowsForAvailable(path: string) {
  return inspect(path, db => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({ name }) => [name, db.query(`SELECT * FROM ${name} ORDER BY 1`).all()]));
}

describe('real SQLite exclusivity, not just a write-lock approximation', () => {
  test.each(['wal-idle-reader', 'wal-read-transaction', 'wal-writer', 'rollback-reader', 'rollback-writer'] as const)(
    '%s blocks even with force; succeeds only after that handle closes', kind => {
      const path = fixture(kind.startsWith('wal')), before = sourceRows(path);
      const holder = new BootCliDatabase(path, kind.endsWith('writer') ? { readwrite: true, create: false } : { readonly: true });
      try {
        holder.exec('PRAGMA busy_timeout=0');
        if (kind.endsWith('writer')) holder.exec('BEGIN IMMEDIATE');
        else if (kind === 'wal-read-transaction' || kind === 'rollback-reader') holder.exec('BEGIN');
        holder.query('SELECT * FROM state_entries').all();
        const result = invoke(['--db', path, '--force-without-service-check'], { inspectServices: () => { throw new Error('force must not inspect CIM'); } });
        expect(result.code).toBe(1);
        const refused = result.records().find(row => row.type === 'database');
        expect(refused.status).toBe('refused');
        expect(refused.reason).toContain('exclusive_probe:SQLITE_BUSY');
        expect(refused.indexes).toEqual([]);
        expect(indexes(path)).toEqual([]);
      } finally {
        if (holder.inTransaction) holder.exec('ROLLBACK');
        holder.close(true);
      }
      expect(sourceRows(path)).toEqual(before);
      expect(invoke(['--db', path, '--force-without-service-check']).code).toBe(0);
    });

  test('an opened but never-read WAL handle is safe: observes newly committed indexes on its first read', () => {
    const path = fixture(true);
    const unopenedReader = new BootCliDatabase(path, { readonly: true });
    try {
      expect(invoke(['--db', path, '--force-without-service-check']).code).toBe(0);
      expect(unopenedReader.query("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").all().length).toBeGreaterThan(0);
    } finally { unopenedReader.close(true); }
  });

  test('the exclusive lock stays held during EVERY index DDL, schema admission follows BEGIN on the same handle', () => {
    const path = fixture(true);
    let began = false, observedRead = false, builds = 0;
    const outcome = buildBootTarget(path, runtime({ open: () => {
      const db = new BootCliDatabase(path, { readwrite: true, create: false });
      const prepare = db.prepare.bind(db), exec = db.exec.bind(db);
      db.prepare = ((...args: unknown[]) => {
        expect(began).toBe(true); observedRead = true; return prepare(...args);
      }) as typeof db.prepare;
      db.exec = ((sql: string) => {
        if (sql.includes('BEGIN EXCLUSIVE')) { const result = exec(sql); began = true; return result; }
        if (/^CREATE INDEX/i.test(sql)) {
          expect(db.inTransaction).toBe(true); builds++;
          const contender = new BootCliDatabase(path, { readwrite: true, create: false });
          try { contender.exec('PRAGMA busy_timeout=0'); expect(() => contender.exec('BEGIN IMMEDIATE')).toThrow(); }
          finally { contender.close(true); }
        }
        return exec(sql);
      }) as typeof db.exec;
      return db;
    } }));
    expect(outcome.status).toBe('ready');
    expect(observedRead).toBe(true);
    expect(builds).toBe(outcome.indexes.filter(row => row.status === 'created').length);
  });
});

describe('read-only process gate and output redaction', () => {
  test.each(['a', 'b'])('refuses daily slot %s including quoted arguments and case/slash differences', letter => {
    const command = `"C:\\bun.exe" --cwd "C:\\ai-work\\DTD\\opencode-pr\\opencode_main-v2-${letter}\\packages\\cli" "${slot(letter)}" "serve" "--service" --password SECRET`;
    const result = classifyBootServices([processRow(command)]);
    expect(result.ok).toBe(true); expect(result.daily.map(p => p.pid)).toEqual([101]);
    expect(classifyBootServices([processRow(command.replaceAll('\\', '/').replace('ai-work/DTD', 'AI-WORK/dtd'))]).daily.length).toBe(1);
    const output = invoke(['--db', 'never-opened.db'], { inspectServices: () => result,
      open: () => { throw new Error('must not open'); }, readText: () => { throw new Error('must not read config'); }, stat: () => { throw new Error('must not stat'); } });
    expect(output.code).toBe(1); expect(output.stdout.join('')).not.toContain('SECRET');
    expect(output.stdout.join('')).not.toContain('--password');
    expect(output.stdout.join('')).not.toContain(command);
  });

  test('prefix siblings/test-home services warn with code path only, not raw command lines', () => {
    for (const codePath of [slot().replace('v2-a\\', 'v2-a-sibling\\'),
      'C:\\ai-work\\DTD\\_agent-worktrees\\opencode-pr\\opencode_main\\v2-run\\worktree\\packages\\cli\\src\\index.ts']) {
      const result = classifyBootServices([processRow(`bun "${codePath}" serve --service --credential SECRET`)]);
      expect(result.daily).toEqual([]); expect(result.other[0]?.codePath).toBe(codePath);
      const output = invoke(['--db', join(createIsolatedTestDir('cp107-other-service-'), 'missing.db')], { inspectServices: () => result });
      expect(output.code).toBe(0); expect(output.records().some(row => row.reason === 'other_contained_service')).toBe(true);
      expect(output.stdout.join('')).not.toContain('SECRET'); expect(output.stdout.join('')).not.toContain('--credential');
    }
  });

  test.each(['conserve --service', 'serve --service-backup', '"serve --service"', '--message "serve --service"'])(
    'negative confusable %s is not a service', suffix => {
      expect(classifyBootServices([processRow(`bun "${slot()}" ${suffix}`)]).daily).toEqual([]);
    });

  test('Windows tokenization preserves escapes and argument boundaries', () => {
    expect(splitProcessCommandLine('"bun.exe" "serve" "--service" "a b"')).toEqual(['bun.exe', 'serve', '--service', 'a b']);
    expect(splitProcessCommandLine('bun "a\\\"b" serve --service')).toEqual(['bun', 'a"b', 'serve', '--service']);
    expect(() => splitProcessCommandLine('bun "unterminated')).toThrow();
  });

  test.each([null, {}, [], [processRow(null)], [processRow('bun serve --service', -1)], [{ ProcessId: 1, Name: 'bun.exe' }]].map(value => ({ value })))(
    'unavailable or malformed CIM input fails closed', ({ value }) => {
      const inspection = classifyBootServices(value);
      expect(inspection.ok).toBe(false);
      expect(invoke(['--db', 'never-opened.db'], { inspectServices: () => inspection,
        open: () => { throw new Error('must not open'); } }).code).toBe(1);
    });

  test('normal null OS command line does not invalidate an otherwise complete snapshot', () => {
    expect(classifyBootServices([processRow(null, 4, 'System')]).ok).toBe(true);
    expect(classifyBootServices([processRow('"notepad++.exe"', 5, 'notepad++.exe')]).ok).toBe(true);
  });

  test('service check is repeated before EACH DB, and late refusal reports the earlier commit honestly', () => {
    const a = fixture(), b = fixture(); let checks = 0, opens = 0;
    const output = invoke(['--db', a, '--db', b], { inspectServices: () => ++checks < 3 ? clear() : blocked(),
      open: path => { opens++; return new BootCliDatabase(path, { create: false, readwrite: true }); } });
    expect(output.code).toBe(1); expect(checks).toBe(3); expect(opens).toBe(1);
    expect(output.records().at(-1).ready).toBe(1); expect(indexes(a).length).toBeGreaterThan(0); expect(indexes(b)).toEqual([]);
  });

  test('real readonly CIM inspection returns structured evidence, never command line fields', () => {
    const result = inspectBootServices();
    expect(typeof result.ok).toBe('boolean');
    if (process.platform === 'win32') expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('CommandLine');
    expect(JSON.stringify(result)).not.toContain('--service');
  });
});

function registry(root: string, projects: Array<{ path: string; active?: number }>): string {
  const path = join(root, 'federation.db');
  const db = new BootCliDatabase(path, { create: true });
  try {
    db.exec('CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT,active INTEGER,db_relative TEXT)');
    const statement = db.prepare('INSERT INTO projects(path,active,db_relative) VALUES(?,?,?)');
    try { for (const project of projects) statement.run(project.path, project.active ?? 1, 'ignored-stale-relative.db'); }
    finally { statement.finalize(); }
  } finally { db.close(true); }
  return path;
}

describe('discovery policy, JSONC and --list without project opens', () => {
  test('JSONC leaves comment-like and comma/bracket sequences INSIDE strings unchanged', () => {
    const config = `{ // comment\n "literal": "https://example.test/a,}/*still*/ //text", "escaped": "quote\\\" ,]", /* block */ "paths": ["a",], }`;
    expect(parseBootJsonc(config)).toEqual({ literal: 'https://example.test/a,}/*still*/ //text', escaped: 'quote" ,]', paths: ['a'] });
    expect(() => parseBootJsonc('{/* unterminated')).toThrow();
    expect(() => parseBootJsonc('{"a":')).toThrow();
  });

  test('reads ONLY selected home slot and emits only roots/exclusions/source/warnings, not provider or plugin secrets', () => {
    const home = createIsolatedTestDir('cp107-config-'), root = join(home, 'prod'); mkdirSync(root);
    const currentPath = join(home, 'launch', 'current.json');
    const configPath = join(home, 'service-config', 'b', 'service.jsonc');
    const reads: string[] = [];
    const result = readBootDiscoveryPolicy(parseBootIndexArguments(['--home', home]), path => {
      reads.push(path);
      if (path === currentPath) return '{"slot":"b"}';
      if (path === configPath) return JSON.stringify({ providers: { secret: 'SECRET' }, plugins: [
        { package: 'other', options: { secret: 'SECRET' } },
        { package: 'C:/home/plugins/sams/abc', options: { projectRoots: [root], projectRootsExclude: [], stateManager: 'SECRET' } },
      ] });
      throw new Error('unexpected read');
    });
    expect(reads).toEqual([currentPath, configPath]);
    expect(result).toEqual({ roots: [root], exclusions: [], source: configPath, warnings: [] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(JSON.stringify(result)).not.toContain('providers');
  });

  test('invalid/unavailable config falls back visibly without disclosing parser contents', () => {
    const result = readBootDiscoveryPolicy(parseBootIndexArguments([]), () => 'SECRET invalid provider content');
    expect(result.source).toContain('built-in'); expect(result.warnings.length).toBe(1);
    expect(result.roots).toEqual(['C:/ai-work/DTD']);
    expect(result.exclusions).toContain('C:/ai-work/DTD/home');
    expect(JSON.stringify(result)).not.toContain('SECRET');
    const partial = readBootDiscoveryPolicy(parseBootIndexArguments([]), path => path.endsWith('current.json')
      ? '{"slot":"a"}' : '{"plugins":[{"package":"C:/plugins/sams/abc","options":{"projectRoots":["C:/unexpected"],"projectRootsExclude":null}}]}');
    expect(partial.roots).toEqual(['C:/ai-work/DTD']);
    expect(partial.exclusions).toContain('C:/ai-work/DTD/home');
    expect(partial.warnings.length).toBe(1);
  });

  test('selects inactive registrations too; excludes roots/prefix siblings and reports missing files without project opens', () => {
    const base = createIsolatedTestDir('cp107-discovery-'), prod = join(base, 'prod'), excluded = join(prod, 'home');
    const inactive = join(prod, 'inactive'), missing = join(prod, 'missing'), outside = join(base, 'prod-sibling');
    for (const dir of [prod, excluded, inactive, missing, outside]) mkdirSync(dir, { recursive: true });
    mkdirSync(join(inactive, '.state'));
    writeFileSync(join(inactive, '.state', 'sams.db'), 'not SQLite; --list must not open it');
    const fed = registry(base, [{ path: inactive, active: 0 }, { path: inactive, active: 1 }, { path: missing }, { path: excluded }, { path: outside }]);
    let registryOpens = 0, projectOpens = 0, checks = 0;
    const output = invoke(['--list', '--federation', fed, '--root', prod, '--exclude', excluded], {
      inspectServices: () => { checks++; return blocked(); }, readText: () => { throw new Error('explicit policy needs no config'); },
      open: (path, kind) => {
        if (kind === 'project') { projectOpens++; throw new Error('list cannot open projects'); }
        registryOpens++; return new BootCliDatabase(path, { readonly: true, create: false });
      },
    });
    expect(output.code).toBe(0); expect(checks).toBe(0); expect(projectOpens).toBe(0); expect(registryOpens).toBe(1);
    const rows = output.records();
    expect(rows.at(-1).listed).toBe(1); expect(rows.at(-1).missing).toBe(1); expect(rows.at(-1).filtered).toBe(2);
    expect(rows.find(row => row.path === join(inactive, '.state', 'sams.db')).status).toBe('listed');
    expect(readFileSync(join(inactive, '.state', 'sams.db'), 'utf8')).toContain('not SQLite');
  });

  test('canonical junction escapes and .state redirects are filtered before any project DB open', () => {
    const base = createIsolatedTestDir('cp107-junction-'), prod = join(base, 'prod'), outside = join(base, 'outside');
    const project = join(prod, 'normal'), alias = join(prod, 'alias'), state = join(project, '.state');
    for (const path of [prod, outside, project]) mkdirSync(path, { recursive: true });
    symlinkSync(outside, alias, 'junction'); symlinkSync(outside, state, 'junction');
    try {
      const fed = registry(base, [{ path: alias }, { path: project }]);
      const opts = parseBootIndexArguments(['--federation', fed, '--root', prod, '--exclude', join(prod, 'home')]);
      const policy: DiscoveryPolicy = { roots: [prod], exclusions: [join(prod, 'home')], source: 'test', warnings: [] };
      const targets = discoverBootTargets(opts, policy, runtime({ stat: () => { throw new Error('no project stat for excluded targets'); } }));
      expect(targets.length).toBe(2); expect(targets.every(t => t.status === 'filtered' && t.reason === 'canonical_root_policy')).toBe(true);
    } finally { unlinkSync(alias); unlinkSync(state); }
  });

  test.skipIf(process.platform !== 'win32')('Windows root case semantics do not reject case-only registrations', () => {
    const base = createIsolatedTestDir('cp107-root-case-'), prod = join(base, 'Prod'), project = join(prod, 'Project');
    mkdirSync(project, { recursive: true });
    const fed = registry(base, [{ path: project.toUpperCase() }]);
    const opts = parseBootIndexArguments(['--list', '--federation', fed, '--root', prod.toLowerCase(), '--exclude', join(prod, 'home')]);
    const policy = readBootDiscoveryPolicy(opts, () => { throw new Error('unused'); });
    expect(discoverBootTargets(opts, policy, runtime()).map(row => row.status)).toEqual(['selected']);
  });

  test('explicit --db replaces all discovery/config/root policy and --list never opens it or checks CIM', () => {
    const path = fixture();
    const output = invoke(['--list', '--db', path], { inspectServices: () => { throw new Error('must not inspect'); },
      open: () => { throw new Error('must not open'); }, readText: () => { throw new Error('must not read config'); } });
    expect(output.code).toBe(0); expect(output.records().at(-1).listed).toBe(1); expect(indexes(path)).toEqual([]);
    const directory = invoke(['--list', '--db', dirname(path)], { open: () => { throw new Error('no directory DB open'); } });
    expect(directory.code).toBe(1); expect(directory.records().at(-1).refused).toBe(1);
  });

  test('schema/lock errors in one DB do not prevent a later independent DB; totals remain nonzero', () => {
    const bad = fixture(), good = fixture();
    const db = new BootCliDatabase(bad); try { db.exec("INSERT INTO schema_migrations VALUES(24,'future',NULL,NULL)"); } finally { db.close(true); }
    const output = invoke(['--db', bad, '--db', good, '--force-without-service-check']);
    expect(output.code).toBe(1); expect(output.records().at(-1).ready).toBe(1); expect(output.records().at(-1).refused).toBe(1);
    expect(indexes(bad)).toEqual([]); expect(indexes(good).length).toBeGreaterThan(0);
  });
});

describe('entrypoint, usage, and absence of plugin activation dependencies', () => {
  test.each([['--unknown'], ['--db'], ['--db', '--list'], ['--db', ':memory:'], ['--federation', 'relative.db'],
    ['--home', 'relative'], ['--list', '--list'], ['--db', 'file:foo'], ['--root', 'relative']].map(args => ({ args })))(
    'clear usage errors before any access: %j', ({ args }) => {
    const output = invoke(args, { inspectServices: () => { throw new Error('must not inspect'); },
      open: () => { throw new Error('must not open'); }, readText: () => { throw new Error('must not read'); } });
    expect(output.code).toBe(2); expect(output.stderr.join('')).toContain('Usage error:'); expect(output.stdout).toEqual([]);
  });

  test('--help makes no CIM, config, filesystem or database calls', () => {
    const output = invoke(['--help'], { inspectServices: () => { throw new Error('must not inspect'); },
      open: () => { throw new Error('must not open'); }, stat: () => { throw new Error('must not stat'); },
      readText: () => { throw new Error('must not read config'); } });
    expect(output.code).toBe(0); expect(output.stdout.join('')).toContain('NEVER SQLite locks');
  });

  test('CLI import graph excludes migrations, plugin, embedding and brokers', () => {
    const scan = new Bun.Transpiler({ loader: 'ts' });
    const seen = new Set<string>();
    function visit(path: string) {
      if (seen.has(path)) return; seen.add(path);
      expect(path.replaceAll('\\', '/')).not.toMatch(/\/(?:plugin|embedding)\/|\/migrations\.ts$|\/core\/database\.ts$/);
      for (const imported of scan.scanImports(readFileSync(path, 'utf8'))) {
        if (!imported.path.startsWith('.')) continue;
        visit(resolve(dirname(path), imported.path.replace(/\.js$/, '.ts')));
      }
    }
    visit(resolve(import.meta.dir, '../../src/cli/ensure-boot-indexes.ts'));
    expect(seen.size).toBeGreaterThan(1);
    expect(readFileSync(resolve(import.meta.dir, '../../scripts/v2/ensure-boot-indexes.ts'), 'utf8')).toContain('runEnsureBootIndexesCli');
  });

  test('real executable prebuilds ONLY a private fixture while the daily service remains up (force bypasses CIM only)', () => {
    const path = fixture(), before = sourceRows(path);
    const result = Bun.spawnSync([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../scripts/v2/ensure-boot-indexes.ts'),
      '--db', path, '--force-without-service-check'], { cwd: resolve(import.meta.dir, '../..'), env: buildCurrentIsolatedChildEnvironment(),
      stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    const stdout = result.stdout.toString();
    expect(stdout.length).toBeLessThan(16_384);
    expect(stdout).not.toContain('CommandLine');
    const records = stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(records.at(-1).ready).toBe(1); expect(sourceRows(path)).toEqual(before);
    expect(indexes(path).length).toBeGreaterThan(0);
  });
});
