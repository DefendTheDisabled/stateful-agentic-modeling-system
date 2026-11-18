/**
 * CP-stm-128 A5, the locator check on its own (C6 file side, §3.2 and §3.7): each step's outcome through the facade,
 * the calls each step makes, the fold, the limits and their precedence, and the same checks on the real filesystem.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { countOccurrences, fileCheckSession, foldForQuote, nodeLocatorFs, type FileObservation, type LocatorFs, type LocatorStat } from '../../src/files/locator-check.js';

/** An in-memory tree: path → file bytes, a directory marker, or a link; every call recorded. */
type Node = { file: Uint8Array } | { dir: true } | { link: true };
function facade(tree: Record<string, Node>, options: { real?: Record<string, string>; grow?: Record<string, Uint8Array>; throwOn?: { call: string; path: string; code?: string } } = {}) {
  const calls: Array<[string, string]> = [];
  const norm = (path: string) => path.replaceAll('\\', '/');
  const fail = (code: string) => Object.assign(new Error(code), { code });
  const raise = (call: string, path: string) => {
    if (options.throwOn && options.throwOn.call === call && norm(path) === options.throwOn.path) throw fail(options.throwOn.code ?? 'EIO');
  };
  const fs: LocatorFs = {
    async lstat(path) {
      calls.push(['lstat', norm(path)]); raise('lstat', norm(path));
      const node = tree[norm(path)];
      if (!node) throw fail('ENOENT');
      const stat: LocatorStat = { isSymbolicLink: () => 'link' in node, isFile: () => 'file' in node, isDirectory: () => 'dir' in node,
        size: 'file' in node ? node.file.length : 0 };
      return stat;
    },
    async realpath(path) {
      calls.push(['realpath', norm(path)]); raise('realpath', norm(path));
      if (options.real?.[norm(path)]) return options.real[norm(path)];
      if (!tree[norm(path)] && norm(path) !== ROOT) throw fail('ENOENT');
      return norm(path);
    },
    async read(path, maxBytes) {
      calls.push(['read', norm(path)]); raise('read', norm(path));
      const node = options.grow?.[norm(path)] ?? (tree[norm(path)] as { file: Uint8Array }).file;
      return node.subarray(0, maxBytes);
    },
  };
  return { fs, calls };
}
const ROOT = 'C:/project';
const text = (value: string) => new TextEncoder().encode(value);
const dirs = (...paths: string[]): Record<string, Node> => Object.fromEntries(paths.map(path => [`${ROOT}/${path}`, { dir: true } as Node]));
const file = (path: string, value: string | Uint8Array): Record<string, Node> => ({ [`${ROOT}/${path}`]: { file: typeof value === 'string' ? text(value) : value } });
const clock = (times: number[] = []) => { let t = 0; return () => (times.length ? times.shift()! : t); };
const limits = (over: Partial<{ maxFileBytes: number; maxFilesRead: number; timeBudgetMs: number }> = {}) =>
  ({ maxFileBytes: 4 * 1024 * 1024, maxFilesRead: 16, timeBudgetMs: 500, ...over });

describe('A5: each step through the facade', () => {
  test('a refused name makes no filesystem call: secret, database and export names, on any segment', async () => {
    for (const [path, why] of [['.env', 'secret_style_name'], ['config/.env.local', 'secret_style_name'], ['data/x.db', 'database_file'],
      ['x.sqlite-wal', 'database_file'], ['out/a.sams-export.md', 'sams_export'], ['dir.sams-export/a.md', 'sams_export']] as const) {
      const { fs, calls } = facade({});
      expect(await fileCheckSession(ROOT, fs, clock()).check({ path, quote: 'words' })).toEqual({ file: 'refused', why });
      expect(calls).toEqual([]);
    }
  });

  test('a place refusal makes only lstat and realpath calls; no refused file is read', async () => {
    const tree = { ...dirs('docs'), [`${ROOT}/docs/link.md`]: { link: true } as Node, ...dirs('docs/sub'), ...file('docs/a.md', 'text') };
    const cases: Array<[string, FileObservation]> = [
      ['docs/link.md', { file: 'refused', why: 'link' }],
      ['docs/sub', { file: 'refused', why: 'not_regular_file' }],
      ['docs/a.md/inner.md', { file: 'refused', why: 'not_regular_file' }],
      ['docs/missing.md', { file: 'file_not_found' }],
      ['nowhere/a.md', { file: 'file_not_found' }],
    ];
    for (const [path, outcome] of cases) {
      const { fs, calls } = facade(tree);
      expect(await fileCheckSession(ROOT, fs, clock()).check({ path, quote: 'text' })).toEqual(outcome);
      expect(calls.every(([call]) => call === 'lstat' || call === 'realpath')).toBe(true);
    }
  });

  test('outside the project through the facade: a real path outside the folder; a refused name on the real path', async () => {
    const tree = { ...dirs('docs'), ...file('docs/a.md', 'text'), ...file('docs/b.md', 'text') };
    const { fs, calls } = facade(tree, { real: { [`${ROOT}/docs/a.md`]: 'C:/elsewhere/a.md', [`${ROOT}/docs/b.md`]: `${ROOT}/secrets/.env` } });
    const session = fileCheckSession(ROOT, fs, clock());
    expect(await session.check({ path: 'docs/a.md', quote: 'text' })).toEqual({ file: 'outside_project' });
    expect(await session.check({ path: 'docs/b.md', quote: 'text' })).toEqual({ file: 'refused', why: 'secret_style_name' });
    expect(calls.some(([call]) => call === 'read')).toBe(false);
    // A path that leaves the project lexically is outside with no call at all.
    const lexical = facade(tree);
    expect(await fileCheckSession(ROOT, lexical.fs, clock()).check({ path: '../other/a.md' })).toEqual({ file: 'outside_project' });
    expect(lexical.calls).toEqual([]);
  });

  test('a file link without quote: only lstat and realpath, never a read; found, file_not_found, refused or outside_project', async () => {
    const tree = { ...dirs('docs'), ...file('docs/a.md', 'text'), [`${ROOT}/docs/l.md`]: { link: true } as Node, ...file('big.md', new Uint8Array(10)) };
    const { fs, calls } = facade(tree, { real: { [`${ROOT}/big.md`]: 'D:/x/big.md' } });
    const session = fileCheckSession(ROOT, fs, clock(), limits({ maxFileBytes: 4 }));
    expect(await session.check({ path: 'docs/a.md' })).toEqual({ file: 'found' });
    expect(await session.check({ path: 'docs/none.md' })).toEqual({ file: 'file_not_found' });
    expect(await session.check({ path: 'docs/l.md' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'big.md' })).toEqual({ file: 'outside_project' });
    expect(calls.some(([call]) => call === 'read')).toBe(false);
    expect(session.filesRead).toBe(0);
  });

  test('step 4 and 5: over the limit by lstat, and a file grown past it between lstat and read, are too_large', async () => {
    const tree = { ...file('big.md', new Uint8Array(9)), ...file('grows.md', text('ab')) };
    const { fs, calls } = facade(tree, { grow: { [`${ROOT}/grows.md`]: new Uint8Array(20).fill(97) } });
    const session = fileCheckSession(ROOT, fs, clock(), limits({ maxFileBytes: 8 }));
    expect(await session.check({ path: 'big.md', quote: 'x' })).toEqual({ file: 'too_large' });
    expect(calls.filter(([call]) => call === 'read')).toEqual([]);
    expect(await session.check({ path: 'grows.md', quote: 'a' })).toEqual({ file: 'too_large' });
    expect(session.filesRead).toBe(0);
  });

  test('a read that throws is not_checked: read_error; an lstat other than ENOENT/ENOTDIR is read_error too', async () => {
    const tree = file('a.md', 'text');
    const read = facade(tree, { throwOn: { call: 'read', path: `${ROOT}/a.md` } });
    expect(await fileCheckSession(ROOT, read.fs, clock()).check({ path: 'a.md', quote: 'text' })).toEqual({ not_checked: 'read_error' });
    const lstat = facade(tree, { throwOn: { call: 'lstat', path: `${ROOT}/a.md`, code: 'EACCES' } });
    expect(await fileCheckSession(ROOT, lstat.fs, clock()).check({ path: 'a.md', quote: 'text' })).toEqual({ not_checked: 'read_error' });
    const notDir = facade(tree, { throwOn: { call: 'lstat', path: `${ROOT}/a.md`, code: 'ENOTDIR' } });
    expect(await fileCheckSession(ROOT, notDir.fs, clock()).check({ path: 'a.md', quote: 'text' })).toEqual({ file: 'file_not_found' });
  });

  test('step 6 and 7: a NUL is not_text; a lossy decode is checked and flagged; overlapping, NFC and typographic folding', async () => {
    const tree = { ...file('nul.md', new Uint8Array([97, 0, 98])), ...file('lossy.md', new Uint8Array([0x77, 0x6f, 0x72, 0x64, 0xff, 0x20, 0x77, 0x6f, 0x72, 0x64])),
      ...file('aaa.md', 'aaa'), ...file('nfc.md', 'cafe\u0301 au lait'), ...file('typo.md', 'He said \u201cI do not recall\u201d \u2014 then\n\n  left.'),
      ...file('twice.md', 'one word and one word') };
    const session = fileCheckSession(ROOT, facade(tree).fs, clock());
    expect(await session.check({ path: 'nul.md', quote: 'a' })).toEqual({ file: 'not_text' });
    expect(await session.check({ path: 'lossy.md', quote: 'word' })).toEqual({ file: 'present_more_than_once', lossy_decode: true });
    expect(await session.check({ path: 'aaa.md', quote: 'aa' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'nfc.md', quote: 'Café' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'typo.md', quote: '"I do not recall" - then left.' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'twice.md', quote: 'ONE WORD' })).toEqual({ file: 'present_more_than_once' });
    expect(await session.check({ path: 'twice.md', quote: 'three words' })).toEqual({ file: 'not_present' });
  });

  test('the fold and the count on their own', () => {
    expect(foldForQuote('A\u2019s \u2018q\u2019 \u2013 \u2212 x\t\n y')).toBe("a's 'q' - - x y");
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('abc', '')).toBe(0);
  });
});

describe('A5: limits and their precedence', () => {
  test('the file cap: later quoted links on new paths are file_cap with no call; a path already read is served; unquoted links are still observed', async () => {
    const tree = { ...file('a.md', 'alpha'), ...file('b.md', 'beta'), ...file('c.md', 'gamma') };
    const { fs, calls } = facade(tree);
    const session = fileCheckSession(ROOT, fs, clock(), limits({ maxFilesRead: 2 }));
    expect(await session.check({ path: 'a.md', quote: 'alpha' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'b.md', quote: 'beta' })).toEqual({ file: 'present_once' });
    const before = calls.length;
    expect(await session.check({ path: 'c.md', quote: 'gamma' })).toEqual({ not_checked: 'file_cap' });
    expect(calls.length).toBe(before);
    expect(await session.check({ path: './a.md', quote: 'ALPHA' })).toEqual({ file: 'present_once' });
    expect(calls.length).toBe(before);
    expect(await session.check({ path: 'c.md' })).toEqual({ file: 'found' });
    expect(session.filesRead).toBe(2);
  });

  test('too_large and refused files take nothing from the cap', async () => {
    const tree = { ...file('big.md', new Uint8Array(10)), ...file('a.md', 'alpha'), ...file('b.md', 'beta') };
    const session = fileCheckSession(ROOT, facade(tree).fs, clock(), limits({ maxFilesRead: 1, maxFileBytes: 8 }));
    expect(await session.check({ path: 'big.md', quote: 'x' })).toEqual({ file: 'too_large' });
    expect(await session.check({ path: '.env', quote: 'x' })).toEqual({ file: 'refused', why: 'secret_style_name' });
    expect(await session.check({ path: 'a.md', quote: 'alpha' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'b.md', quote: 'beta' })).toEqual({ not_checked: 'file_cap' });
  });

  test('the time budget, checked before each target, precedes the cap: every remaining link is not_checked: time', async () => {
    const tree = { ...file('a.md', 'alpha'), ...file('b.md', 'beta') };
    const { fs, calls } = facade(tree);
    // Start at 0; the first check sees 100 ms, the second 600 ms (past the 500 ms budget).
    const session = fileCheckSession(ROOT, fs, clock([0, 100, 600, 600, 600]), limits({ maxFilesRead: 1 }));
    expect(await session.check({ path: 'a.md', quote: 'alpha' })).toEqual({ file: 'present_once' });
    const before = calls.length;
    expect(await session.check({ path: 'b.md', quote: 'beta' })).toEqual({ not_checked: 'time' });
    expect(await session.check({ path: 'b.md' })).toEqual({ not_checked: 'time' });
    expect(session.timeSpent()).toBe(true);
    expect(calls.length).toBe(before);
  });
});

describe('A5: the real filesystem (this host)', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } } });
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'cp128-locator-')); roots.push(root);
    mkdirSync(join(root, 'records'), { recursive: true });
    writeFileSync(join(root, 'records', 'letter.md'), 'We received your request on March 3.');
    for (const nested of ['.git', 'node_modules/pkg', 'vendor/repo/.git']) {
      mkdirSync(join(root, nested), { recursive: true });
      writeFileSync(join(root, nested, 'note.md'), 'nested words');
    }
    writeFileSync(join(root, '.env'), 'SECRET=1');
    return root;
  };

  test('found, quoted, nested repositories and their .git and node_modules, a directory, a refused name, a missing file', async () => {
    const root = project();
    const session = fileCheckSession(root, await nodeLocatorFs(), () => performance.now());
    expect(await session.check({ path: 'records/letter.md', quote: 'received your request on March 3' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: 'records/letter.md' })).toEqual({ file: 'found' });
    for (const nested of ['.git/note.md', 'node_modules/pkg/note.md', 'vendor/repo/.git/note.md']) {
      expect(await session.check({ path: nested, quote: 'nested words' })).toEqual({ file: 'present_once' });
    }
    expect(await session.check({ path: 'records', quote: 'x' })).toEqual({ file: 'refused', why: 'not_regular_file' });
    expect(await session.check({ path: '.env', quote: 'SECRET' })).toEqual({ file: 'refused', why: 'secret_style_name' });
    expect(await session.check({ path: 'records/none.md' })).toEqual({ file: 'file_not_found' });
  });

  test('path case is not folded: the filesystem decides (found on this host\'s NTFS; Linux is the WSL run)', async () => {
    const root = project();
    const session = fileCheckSession(root, await nodeLocatorFs(), () => performance.now());
    const outcome = await session.check({ path: 'RECORDS/Letter.md', quote: 'March 3' });
    expect(outcome).toEqual(process.platform === 'win32' ? { file: 'present_once' } : { file: 'file_not_found' });
  });

  test('the real read stops at the limit plus one byte', async () => {
    const root = project();
    writeFileSync(join(root, 'big.md'), 'x'.repeat(100));
    const fs = await nodeLocatorFs();
    expect((await fs.read(join(root, 'big.md'), 11)).length).toBe(11);
    const session = fileCheckSession(root, fs, () => performance.now(), limits({ maxFileBytes: 10 }));
    expect(await session.check({ path: 'big.md', quote: 'x' })).toEqual({ file: 'too_large' });
    expect(posix.basename('a/b')).toBe('b');
  });

  // Audit S2: the link refusal shown on the real adapter, not a facade that manufactures isSymbolicLink().
  test.if(process.platform === 'win32')('Windows: a file reached through a directory junction inside the project is refused as a link, with no read', async () => {
    const root = project();
    mkdirSync(join(root, 'real', 'inner'), { recursive: true });
    writeFileSync(join(root, 'real', 'inner', 'note.md'), 'marker words');
    symlinkSync(join(root, 'real'), join(root, 'junc'), 'junction'); // needs no privilege
    const real = await nodeLocatorFs();
    const reads: string[] = [];
    const fs: LocatorFs = { ...real, read: (path, max) => { reads.push(path); return real.read(path, max); } };
    const session = fileCheckSession(root, fs, () => performance.now());
    expect(await session.check({ path: 'junc/inner/note.md', quote: 'marker words' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'junc/inner/note.md' })).toEqual({ file: 'refused', why: 'link' });
    expect(reads).toEqual([]);
    // The control beside it: the same file by its ordinary path is read.
    expect(await session.check({ path: 'real/inner/note.md', quote: 'marker words' })).toEqual({ file: 'present_once' });
    expect(reads.length).toBe(1);
  });

  test.if(process.platform === 'win32')('Windows: aliases of a refused name never come back as a quote count', async () => {
    const root = project();
    writeFileSync(join(root, 'probe.env'), 'marker words');
    const fs = await nodeLocatorFs();
    const session = (windows: boolean) => fileCheckSession(root, fs, () => performance.now(), undefined, { windows });
    expect(await session(true).check({ path: 'probe.env', quote: 'marker' })).toEqual({ file: 'refused', why: 'secret_style_name' });
    expect(await session(true).check({ path: 'PROBE.ENV', quote: 'marker' })).toEqual({ file: 'refused', why: 'secret_style_name' });
    // This Bun does not strip a trailing space or dot from the last component: the alias names no file.
    for (const alias of ['probe.env ', 'probe.env.', 'probe.env. . ']) {
      expect(await session(true).check({ path: alias, quote: 'marker' })).toEqual({ file: 'file_not_found' });
    }
    // The stream spelling: refused unlooked-at under Windows rules; even without them the real-path name test refuses it.
    expect(await session(true).check({ path: 'probe.env::$DATA', quote: 'marker' })).toEqual({ file: 'refused', why: 'not_regular_file' });
    expect(await session(false).check({ path: 'probe.env::$DATA', quote: 'marker' })).toEqual({ file: 'refused', why: 'secret_style_name' });
  });

  test.if(process.platform !== 'win32')('Linux: file and directory symbolic links, inside and out, are refused as links; a colon is an ordinary character', async () => {
    const root = project();
    mkdirSync(join(root, 'real', 'inner'), { recursive: true });
    writeFileSync(join(root, 'real', 'inner', 'note.md'), 'marker words');
    writeFileSync(join(root, '.env:x'), 'marker words');
    symlinkSync(join(root, 'records', 'letter.md'), join(root, 'filelink.md'));
    symlinkSync(join(root, 'real'), join(root, 'dirlink'));
    symlinkSync('/etc/hostname', join(root, 'outlink'));
    const session = fileCheckSession(root, await nodeLocatorFs(), () => performance.now());
    expect(await session.check({ path: 'filelink.md', quote: 'March 3' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'filelink.md' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'dirlink/inner/note.md', quote: 'marker' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'outlink', quote: 'a' })).toEqual({ file: 'refused', why: 'link' });
    expect(await session.check({ path: 'real/inner/note.md', quote: 'marker' })).toEqual({ file: 'present_once' });
    expect(await session.check({ path: '.env:x', quote: 'marker' })).toEqual({ file: 'present_once' });
  });
});

describe('Audit S1: Windows stream spellings', () => {
  const streams = ['.env:proof', 'sams.db:proof', 'notes.md::$DATA', 'docs:x/notes.md'];
  test('under Windows rules a path component with a colon is refused as not_regular_file with no filesystem call', async () => {
    for (const path of streams) {
      for (const quote of ['proof', undefined]) {
        const { fs, calls } = facade({ ...file('.env', 'x'), ...file('sams.db', 'x'), ...file('notes.md', 'proof'), ...dirs('docs') });
        const session = fileCheckSession(ROOT, fs, clock(), limits(), { windows: true });
        expect(await session.check({ path, ...(quote ? { quote } : {}) })).toEqual({ file: 'refused', why: 'not_regular_file' });
        expect(calls).toEqual([]);
      }
    }
    const { fs, calls } = facade({ ...file('notes.md', 'proof') });
    expect(await fileCheckSession(ROOT, fs, clock(), limits(), { windows: true }).check({ path: 'notes.md', quote: 'proof' })).toEqual({ file: 'present_once' });
    expect(calls.map(([call]) => call)).toContain('read');
  });

  test('under other rules a colon is an ordinary character: the same paths reach lstat', async () => {
    for (const path of streams) {
      const { fs, calls } = facade({ ...file(path, 'proof'), ...dirs('docs:x') });
      const outcome = await fileCheckSession(ROOT, fs, clock(), limits(), { windows: false }).check({ path, quote: 'proof' });
      expect(calls[0]?.[0]).toBe('lstat');
      expect(outcome).toEqual({ file: 'present_once' });
    }
  });
});
