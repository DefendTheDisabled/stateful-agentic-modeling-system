/**
 * Release item D, round 12 (review R11): the filesystem enumeration, enforced.
 *
 * Six review rounds each found a pathname used after an earlier identity check, in a place a prose enumeration had
 * missed. So D's files no longer touch the filesystem themselves: every create, write, rename, link, copy, removal,
 * folder creation or listing, every read of an archive, image, approval or record, and every SQLite open on D's paths
 * goes through src/core/bound-fs.ts, whose methods re-check a bound folder (and file) immediately before each call.
 * This test fails if any of D's files calls such a primitive itself, or opens a database itself, except on a line
 * marked `// bound-fs: <id>` whose id is in the short ALLOWLIST below, each with its reason and exact count.
 *
 * Allowed directly (they write nothing and read no file content): existsSync, statSync, lstatSync, fstatSync,
 * realpathSync, statfsSync, accessSync and the promise `stat`/`lstat`/`access`; and, on descriptors only core/bound-fs.ts
 * can open (openSync is forbidden here), readSync, fsyncSync and closeSync. core/database.ts defines the openers and is
 * not one of D's files; calling them is what is checked. Federation openers (core/federation.ts) open the workspace's
 * federation database, not one of D's paths, and are not matched.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..', '..');

/** D's files: every path that writes a project database, a backup, an approval, a record or a restore. */
const D_FILES = [
  'src/lifecycle/backup.ts',
  'src/lifecycle/premigration-upgrade.ts',
  'src/lifecycle/premigration-backup.ts',
  'src/lifecycle/backup-job.ts',
  'src/lifecycle/backup-launcher.ts',
  'src/lifecycle/backup-worker.ts',
  'src/core/migration-gate.ts',
  'src/core/project-migration.ts',
  'src/host/v2/server.ts',
  'src/host/v2/capabilities.ts',
  'src/plugin/index.ts',
  'scripts/apply-migrations.ts',
  'scripts/restore-backup.ts',
  'scripts/restore-steps.ts',
] as const;

/** The only raw uses left in D's files, by marker id: where, how many marked lines, and why. */
const ALLOWLIST: Record<string, { file: string; count: number; reason: string }> = {
  'dev-registry': {
    file: 'src/plugin/index.ts', count: 2,
    reason: "Release item L's `_dev-registry` pseudo-project block (its own admission is L's): it creates "
      + '`_dev-registry/.state` and opens that database. Not one of D\'s paths; kept as L landed it.',
  },
  'opencode-history': {
    file: 'src/plugin/index.ts', count: 1,
    reason: "OpenCode's own session database (v1 history), opened read-only. Not one of D's paths.",
  },
};

const FS_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']);
const FS_ALLOWED_IMPORTS = new Set([
  'existsSync', 'statSync', 'lstatSync', 'fstatSync', 'realpathSync', 'statfsSync', 'accessSync',
  'readSync', 'fsyncSync', 'closeSync', 'stat', 'lstat', 'access',
]);
/** Raw filesystem calls that write, remove, create, list or read content (sync names are matched whether imported or not). */
const FS_FORBIDDEN_SYNC = [
  'openSync', 'writeFileSync', 'appendFileSync', 'writeSync', 'writevSync', 'renameSync', 'linkSync', 'symlinkSync',
  'copyFileSync', 'cpSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'mkdirSync', 'mkdtempSync', 'truncateSync',
  'ftruncateSync', 'readFileSync', 'readdirSync', 'opendirSync', 'utimesSync', 'futimesSync', 'lutimesSync', 'chmodSync',
  'fchmodSync', 'chownSync', 'createWriteStream', 'createReadStream',
];
/** Promise/callback names: matched when imported from an fs module. */
const FS_FORBIDDEN_ASYNC = ['open', 'writeFile', 'appendFile', 'rename', 'link', 'symlink', 'copyFile', 'cp', 'unlink', 'rm',
  'rmdir', 'mkdir', 'mkdtemp', 'truncate', 'readFile', 'readdir', 'opendir', 'utimes', 'chmod', 'chown'];
/** core/database.ts openers. */
const DB_OPENERS = ['openDatabase', 'openDatabaseUnconfigured', 'openExistingDatabase', 'openInternal',
  'openInternalUnconfigured', 'openReadonly', 'openReadonlyUnconfigured'];

interface Lexed { code: string; strings: string }

/**
 * Source text with comments removed and string contents blanked (`code`), and only string contents (`strings`); both
 * keep every newline, so offsets map to the same lines. Template literals' `${…}` parts are code; regular expression
 * literals are blanked in both.
 */
export function lex(text: string): Lexed {
  const code: string[] = [];
  const strings: string[] = [];
  const blank = (c: string) => (c === '\n' ? '\n' : ' ');
  const asCode = (c: string) => { code.push(c); strings.push(blank(c)); };
  const asString = (c: string) => { code.push(blank(c)); strings.push(c); };
  const asNothing = (c: string) => { code.push(blank(c)); strings.push(blank(c)); };
  const templateDepth: number[] = [];
  let last = '';
  let word = '';
  let i = 0;
  const regexAllowed = () => last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last)
    || ['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await'].includes(word);
  const readTemplate = (): void => {
    // At the opening backtick or a closing brace of a ${...} part: read string text to the next ` or ${.
    while (i < text.length) {
      const c = text[i]!;
      if (c === '\\') { asString(c); asString(text[i + 1] ?? ''); i += 2; continue; }
      if (c === '`') { asNothing(c); i++; last = 'x'; word = ''; return; }
      if (c === '$' && text[i + 1] === '{') { asNothing(c); asNothing('{'); i += 2; templateDepth.push(0); last = '{'; word = ''; return; }
      asString(c); i++;
    }
  };
  while (i < text.length) {
    const c = text[i]!;
    const d = text[i + 1];
    if (c === '/' && d === '/') { while (i < text.length && text[i] !== '\n') { asNothing(text[i]!); i++; } continue; }
    if (c === '/' && d === '*') {
      asNothing(c); asNothing(d); i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { asNothing(text[i]!); i++; }
      if (i < text.length) { asNothing('*'); asNothing('/'); i += 2; }
      continue;
    }
    if (c === "'" || c === '"') {
      asNothing(c); i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') {
        if (text[i] === '\\') { asString(text[i]!); i++; }
        if (i < text.length) { asString(text[i]!); i++; }
      }
      if (i < text.length) { asNothing(text[i]!); i++; }
      last = 'x'; word = '';
      continue;
    }
    if (c === '`') { asNothing(c); i++; readTemplate(); continue; }
    if (c === '/' && regexAllowed()) {
      asNothing(c); i++;
      let inClass = false;
      while (i < text.length && text[i] !== '\n') {
        const r = text[i]!;
        if (r === '\\') { asNothing(r); i++; if (i < text.length) { asNothing(text[i]!); i++; } continue; }
        if (r === '[') inClass = true; else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        asNothing(r); i++;
      }
      if (i < text.length && text[i] === '/') { asNothing('/'); i++; }
      while (i < text.length && /[a-z]/i.test(text[i]!)) { asNothing(text[i]!); i++; }
      last = 'x'; word = '';
      continue;
    }
    if (templateDepth.length > 0) {
      if (c === '{') templateDepth[templateDepth.length - 1]!++;
      else if (c === '}') {
        if (templateDepth[templateDepth.length - 1] === 0) { templateDepth.pop(); asNothing(c); i++; readTemplate(); continue; }
        templateDepth[templateDepth.length - 1]!--;
      }
    }
    asCode(c);
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) word = (/[A-Za-z0-9_$]/.test(last) ? word : '') + c; else word = '';
      last = c;
    }
    i++;
  }
  return { code: code.join(''), strings: strings.join('') };
}

interface Finding { file: string; line: number; what: string; marker: string | null }

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every raw filesystem or database use in `text` (one of D's files), with the marker on its line. */
export function scan(file: string, text: string): { findings: Finding[]; importProblems: string[] } {
  const { code, strings } = lex(text);
  const lines = text.split('\n');
  const markerOf = (line: number) => /\/\/\s*bound-fs:\s*([a-z0-9-]+)/.exec(lines[line - 1] ?? '')?.[1] ?? null;
  const findings: Finding[] = [];
  const importProblems: string[] = [];
  const importedFs = new Set<string>();

  // Imports from fs modules: named only, no aliases; anything not on the allowed list must be justified by a marked call.
  const importRe = /import\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(importRe)) {
    if (!FS_MODULES.has(m[3]!) || m[1]) continue;
    const clause = m[2]!.trim();
    if (!clause.startsWith('{') || clause.includes('*')) { importProblems.push(`${file}: ${m[0]} (only named fs imports)`); continue; }
    for (const part of clause.replace(/[{}]/g, '').split(',').map(s => s.trim()).filter(Boolean)) {
      if (/\sas\s/.test(part)) { importProblems.push(`${file}: renamed fs import "${part}"`); continue; }
      const name = part.replace(/^type\s+/, '');
      importedFs.add(name);
    }
  }
  if (/require\(\s*['"](node:)?fs(\/promises)?['"]\s*\)/.test(text)) importProblems.push(`${file}: require of an fs module`);
  // The openers are matched by name: a namespace import of core/database.ts would hide them.
  if (/import\s+\*\s+as\s+\w+\s+from\s+['"][^'"]*core\/database\.js['"]/.test(text)) {
    importProblems.push(`${file}: namespace import of core/database.ts`);
  }
  const fsNames = [...FS_FORBIDDEN_SYNC, ...FS_FORBIDDEN_ASYNC.filter(n => importedFs.has(n))];
  const callRe = new RegExp(`(?<![.\\w$])(${fsNames.map(escape).join('|')})\\s*\\(`, 'g');
  for (const m of code.matchAll(callRe)) {
    const line = lineAt(code, m.index!);
    findings.push({ file, line, what: m[1]!, marker: markerOf(line) });
  }
  const openerRe = new RegExp(`(?<![.\\w$])(${DB_OPENERS.map(escape).join('|')})\\s*\\(`, 'g');
  for (const m of code.matchAll(openerRe)) {
    const line = lineAt(code, m.index!);
    if (/^\s*(export\s+)?function\b/.test(lines[line - 1] ?? '')) continue;
    findings.push({ file, line, what: m[1]!, marker: markerOf(line) });
  }
  for (const m of code.matchAll(/\bnew\s+(Database|FinalizingDatabase)\s*\(/g)) {
    const line = lineAt(code, m.index!);
    findings.push({ file, line, what: `new ${m[1]}`, marker: markerOf(line) });
  }
  for (const m of code.matchAll(/\bBun\s*\.\s*(write|file)\s*\(/g)) {
    const line = lineAt(code, m.index!);
    findings.push({ file, line, what: `Bun.${m[1]}`, marker: markerOf(line) });
  }
  // SQL text naming a destination (VACUUM INTO '<path>'), not a message that mentions the statement.
  for (const m of strings.matchAll(/VACUUM\s+INTO\s+['"]/gi)) {
    const line = lineAt(strings, m.index!);
    findings.push({ file, line, what: 'VACUUM INTO', marker: markerOf(line) });
  }
  // An fs import outside the allowed list is justified only by a marked call of that name in this file.
  for (const name of importedFs) {
    if (FS_ALLOWED_IMPORTS.has(name)) continue;
    if (name === 'constants') { importProblems.push(`${file}: imports fs constants (copy and open flags belong in core/bound-fs.ts)`); continue; }
    if (!findings.some(f => f.what === name && f.marker !== null)) importProblems.push(`${file}: imports ${name} from an fs module`);
  }
  return { findings, importProblems };
}

function scanAll() {
  const findings: Finding[] = [];
  const importProblems: string[] = [];
  for (const file of D_FILES) {
    const r = scan(file, readFileSync(join(repo, file), 'utf8'));
    findings.push(...r.findings);
    importProblems.push(...r.importProblems);
  }
  return { findings, importProblems };
}

describe('release item D round 12: D\'s files touch the filesystem only through core/bound-fs.ts', () => {
  test('every file of D exists (the list is current)', () => {
    expect(D_FILES.filter(file => !existsSync(join(repo, file)))).toEqual([]);
    expect(existsSync(join(repo, 'src/core/bound-fs.ts'))).toBe(true);
  });

  test('no raw write, removal, creation, listing, content read or database open outside the allowlist', () => {
    const { findings, importProblems } = scanAll();
    const unmarked = findings.filter(f => f.marker === null).map(f => `${f.file}:${f.line} ${f.what}`);
    expect(unmarked).toEqual([]);
    expect(importProblems).toEqual([]);
  });

  test('every marker is on the allowlist, in its file, with its exact count', () => {
    const { findings } = scanAll();
    const marked = findings.filter(f => f.marker !== null);
    const unknown = marked.filter(f => !ALLOWLIST[f.marker!] || ALLOWLIST[f.marker!]!.file !== f.file)
      .map(f => `${f.file}:${f.line} ${f.what} (${f.marker})`);
    expect(unknown).toEqual([]);
    const counts = Object.fromEntries(Object.keys(ALLOWLIST).map(id => [id, marked.filter(f => f.marker === id).length]));
    expect(counts).toEqual(Object.fromEntries(Object.entries(ALLOWLIST).map(([id, entry]) => [id, entry.count])));
    for (const entry of Object.values(ALLOWLIST)) expect(entry.reason.length).toBeGreaterThan(20);
  });
});

describe('the guard discriminates (calibration: confusable cases, opposite results)', () => {
  const findingsIn = (text: string) => scan('sample.ts', text);
  const unmarked = (text: string) => findingsIn(text).findings.filter(f => f.marker === null).map(f => f.what);

  test('raw calls are found; the same words in comments, strings, regexes and bound methods are not', () => {
    expect(unmarked("import { unlinkSync } from 'node:fs';\nunlinkSync(path);\n")).toEqual(['unlinkSync']);
    expect(unmarked('// unlinkSync(path)\n/* renameSync(a, b) */\nconst s = "mkdirSync(x)";\nconst t = `openSync(${1})`;\n')).toEqual([]);
    expect(unmarked('folder.unlink(file);\nfolder.mkdir(name, o);\nfs2.readFileSync(p);\n')).toEqual([]);
    expect(unmarked("const re = /'/g; const x = path.replace(re, \"''\");\nwriteFileSync(p, d);\n")).toEqual(['writeFileSync']);
    expect(unmarked("const u = 'http://example'; copyFileSync(a, b);\n")).toEqual(['copyFileSync']);
    expect(unmarked('const t = `${renameSync(a, b)}`;\n')).toEqual(['renameSync']);
  });

  test('database opens and VACUUM INTO are found; marked lines are reported with their marker', () => {
    expect(unmarked("const db = new Database(p, { readonly: true });\n")).toEqual(['new Database']);
    expect(unmarked("const db = openExistingDatabase(p);\nconst e = new FinalizingDatabase(p);\n"))
      .toEqual(['openExistingDatabase', 'new FinalizingDatabase']);
    expect(unmarked("db.exec(`VACUUM INTO '${p}'`);\n")).toEqual(['VACUUM INTO']);
    expect(unmarked('// VACUUM INTO is SQLite\'s copy\nout.warn(`VACUUM INTO failed: ${e}`);\n')).toEqual([]);
    expect(findingsIn("import * as database from '../core/database.js';\n").importProblems).toHaveLength(1);
    const marked = findingsIn("mkdirSync(p); // bound-fs: dev-registry\n").findings;
    expect(marked.map(f => [f.what, f.marker])).toEqual([['mkdirSync', 'dev-registry']]);
  });

  test('imports: aliases, namespaces and unjustified names are refused; allowed reads pass', () => {
    expect(findingsIn("import { unlinkSync as u } from 'node:fs';\n").importProblems).toHaveLength(1);
    expect(findingsIn("import * as fs from 'node:fs';\n").importProblems).toHaveLength(1);
    expect(findingsIn("import { rename } from 'node:fs/promises';\nawait rename(a, b);\n").findings.map(f => f.what)).toEqual(['rename']);
    expect(findingsIn("import { readdirSync } from 'node:fs';\n").importProblems).toEqual(['sample.ts: imports readdirSync from an fs module']);
    expect(findingsIn("import { existsSync, statSync, lstatSync } from 'node:fs';\n").importProblems).toEqual([]);
    expect(findingsIn("const fs = require('node:fs');\n").importProblems).toHaveLength(1);
  });

  test('a raw call added to a real file of D is caught (positive control on real text)', () => {
    const real = readFileSync(join(repo, 'src/lifecycle/backup.ts'), 'utf8');
    expect(scan('backup.ts', real).findings.filter(f => f.marker === null)).toEqual([]);
    const tampered = real + "\nfunction leak(p: string) { unlinkSync(p); }\n";
    expect(scan('backup.ts', tampered).findings.filter(f => f.marker === null).map(f => f.what)).toEqual(['unlinkSync']);
    const confusable = real + "\n// unlinkSync(p) would be refused\nconst note = 'unlinkSync(p)';\n";
    expect(scan('backup.ts', confusable).findings.filter(f => f.marker === null)).toEqual([]);
  });
});
