/** Author: Assistant-Sonnet 2026-11-20T15:25-06:00 — CP-stm-097 T-ZIP-1: the narrow ZIP member reader.
 * Archives are written here by a small writer (so every refusal can be constructed) and, when bsdtar is installed, by
 * an independent tool, so the reader is not judged only against the layout its author imagined. */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { SetupArchiveError, extractZipMembers, listZipMembers, type ZipMemberSpec } from '../../../src/embedding/setup/zip.js';

const root = mkdtempSync(join(tmpdir(), 'cp097b-zip-'));
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ purpose: 'synthetic ZIP fixtures only', pid: process.pid, created: new Date().toISOString() }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

interface TestEntry {
  name: string;
  data?: Buffer;
  method?: number;
  flags?: number;
  /** Exact bytes stored for the member; by default `data` stored or deflated according to `method`. */
  raw?: Buffer;
  /** Central-directory overrides; the local header keeps the true sizes. */
  uncompressedSize?: number;
  compressedSize?: number;
  localName?: string;
  localExtra?: Buffer;
  descriptor?: boolean;
  diskStart?: number;
}
interface TestTail { total?: number; onDisk?: number; disk?: number; directoryDisk?: number; zip64Locator?: boolean; comment?: Buffer }

function zipBytes(entries: readonly TestEntry[], tail: TestTail = {}): Buffer {
  const body: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const method = e.method ?? 8, data = e.data ?? Buffer.alloc(0), flags = (e.flags ?? 0) | (e.descriptor ? 8 : 0);
    const raw = e.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const name = Buffer.from(e.name), localName = Buffer.from(e.localName ?? e.name), extra = e.localExtra ?? Buffer.alloc(0);
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(0),
      u32(e.descriptor ? 0 : raw.length), u32(e.descriptor ? 0 : data.length), u16(localName.length), u16(extra.length), localName, extra]);
    const descriptor = e.descriptor ? Buffer.concat([u32(0x08074b50), u32(0), u32(raw.length), u32(data.length)]) : Buffer.alloc(0);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(0),
      u32(e.compressedSize ?? raw.length), u32(e.uncompressedSize ?? data.length), u16(name.length), u16(0), u16(0),
      u16(e.diskStart ?? 0), u16(0), u32(0), u32(offset), name]));
    body.push(local, raw, descriptor);
    offset += local.length + raw.length + descriptor.length;
  }
  const directory = Buffer.concat(central), comment = tail.comment ?? Buffer.alloc(0);
  const locator = tail.zip64Locator ? Buffer.concat([u32(0x07064b50), Buffer.alloc(16)]) : Buffer.alloc(0);
  const eocd = Buffer.concat([u32(0x06054b50), u16(tail.disk ?? 0), u16(tail.directoryDisk ?? 0), u16(tail.onDisk ?? entries.length),
    u16(tail.total ?? entries.length), u32(directory.length), u32(offset), u16(comment.length), comment]);
  return Buffer.concat([...body, directory, locator, eocd]);
}

let counter = 0;
function fixture(entries: readonly TestEntry[], tail?: TestTail): { archive: string; out: string; spec: (name: string, bytes: number) => ZipMemberSpec } {
  const dir = mkdtempSync(join(root, `t${++counter}-`)), out = join(dir, 'out');
  mkdirSync(out);
  const archive = join(dir, 'a.zip');
  writeFileSync(archive, zipBytes(entries, tail));
  return { archive, out, spec: (name, bytes) => ({ name, bytes, destination: join(out, name.replace(/[^\w.-]/g, '_')) }) };
}
const refusal = async (promise: Promise<unknown>): Promise<SetupArchiveError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(SetupArchiveError);
  expect((error as SetupArchiveError).cause).toBe('archive_layout');
  return error as SetupArchiveError;
};

const stored = randomBytes(5000);
const deflated = Buffer.from('compressible engine bytes '.repeat(4000));
/** Windows 10+ ships bsdtar, which writes real ZIPs (data descriptors included); GNU tar cannot, so the arm is a visible skip there. */
const bsdtar = (() => { try { const r = Bun.spawnSync(['tar', '--version']); return r.exitCode === 0 && /bsdtar/i.test(r.stdout.toString()); } catch { return false; } })();

describe('T-ZIP-1 member extraction', () => {
  test('stored and deflate members come out byte-exact, and only the requested names are written', async () => {
    const f = fixture([
      { name: 'llama-server.exe', data: deflated }, { name: 'ggml-cuda.dll', data: stored, method: 0 },
      { name: 'unrequested.dll', data: Buffer.from('never written') }, { name: 'bin/', method: 0 },
    ]);
    await extractZipMembers(f.archive, [f.spec('llama-server.exe', deflated.length), f.spec('ggml-cuda.dll', stored.length)]);
    expect(readdirSync(f.out).sort()).toEqual(['ggml-cuda.dll', 'llama-server.exe']);
    expect(readFileSync(join(f.out, 'llama-server.exe')).equals(deflated)).toBe(true);
    expect(readFileSync(join(f.out, 'ggml-cuda.dll')).equals(stored)).toBe(true);
  });

  test('listZipMembers returns file names only, not directory entries', async () => {
    const f = fixture([{ name: 'a.dll', data: stored }, { name: 'bin/', method: 0 }, { name: 'bin/b.dll', data: stored }]);
    expect([...await listZipMembers(f.archive)].sort()).toEqual(['a.dll', 'bin/b.dll']);
  });

  test('takes sizes from the central directory and the data offset from the local header (descriptor, local extra, comment holding a signature)', async () => {
    const f = fixture(
      [{ name: 'a.dll', data: deflated, descriptor: true, localExtra: Buffer.from('x'.repeat(37)) }, { name: 'b.dll', data: stored, method: 0, descriptor: true }],
      { comment: Buffer.concat([Buffer.from('PK'), u32(0x06054b50), Buffer.from('tail')]) });
    await extractZipMembers(f.archive, [f.spec('b.dll', stored.length), f.spec('a.dll', deflated.length)]);
    expect(readFileSync(join(f.out, 'a.dll')).equals(deflated)).toBe(true);
    expect(readFileSync(join(f.out, 'b.dll')).equals(stored)).toBe(true);
  });

  test('an empty stored member extracts as an empty file', async () => {
    const f = fixture([{ name: 'empty.txt', method: 0 }]);
    await extractZipMembers(f.archive, [f.spec('empty.txt', 0)]);
    expect(statSync(join(f.out, 'empty.txt')).size).toBe(0);
  });

  test('a member that is not requested may be encrypted or use an unsupported method without stopping the rest', async () => {
    const f = fixture([{ name: 'odd1.bin', data: stored, flags: 1 }, { name: 'odd2.bin', data: stored, method: 12, raw: stored }, { name: 'a.dll', data: stored }]);
    await extractZipMembers(f.archive, [f.spec('a.dll', stored.length)]);
    expect(readdirSync(f.out)).toEqual(['a.dll']);
  });

  test.skipIf(!bsdtar)('an archive written by an independent tool (bsdtar) extracts byte-exact', async () => {
    const dir = mkdtempSync(join(root, `tar${++counter}-`)), source = join(dir, 'src'), out = join(dir, 'out');
    mkdirSync(source); mkdirSync(out);
    writeFileSync(join(source, 'one.bin'), deflated); writeFileSync(join(source, 'two.bin'), stored);
    const made = Bun.spawnSync(['tar', '-a', '-cf', join(dir, 'real.zip'), '-C', source, 'one.bin', 'two.bin']);
    expect(made.exitCode).toBe(0);
    expect([...await listZipMembers(join(dir, 'real.zip'))].sort()).toEqual(['one.bin', 'two.bin']);
    await extractZipMembers(join(dir, 'real.zip'), [
      { name: 'one.bin', bytes: deflated.length, destination: join(out, 'one.bin') }, { name: 'two.bin', bytes: stored.length, destination: join(out, 'two.bin') }]);
    expect(readFileSync(join(out, 'one.bin')).equals(deflated)).toBe(true);
    expect(readFileSync(join(out, 'two.bin')).equals(stored)).toBe(true);
  }, 30_000);
});

describe('T-ZIP-1 refusals', () => {
  const good: TestEntry = { name: 'good.dll', data: stored };
  const wholeArchive: Array<[string, TestEntry[], RegExp, TestTail?]> = [
    ['an exact duplicate name', [good, { name: 'dup.dll', data: stored }, { name: 'dup.dll', data: stored }], /duplicate member name/],
    ['a name equal ignoring case', [good, { name: 'Dup.dll', data: stored }, { name: 'dup.DLL', data: stored }], /duplicate member name/],
    ['an absolute name with a leading slash', [good, { name: '/abs.dll', data: stored }], /absolute/],
    ['an absolute name with a leading backslash', [good, { name: '\\abs.dll', data: stored }], /absolute/],
    ['a drive-letter name', [good, { name: 'C:evil.dll', data: stored }], /absolute/],
    ['a backslash in a name', [good, { name: 'dir\\evil.dll', data: stored }], /backslash/],
    ['a leading .. segment', [good, { name: '../evil.dll', data: stored }], /unsafe path segment/],
    ['a .. segment inside a name', [good, { name: 'a/../evil.dll', data: stored }], /unsafe path segment/],
    ['an empty segment', [good, { name: 'a//evil.dll', data: stored }], /unsafe path segment/],
    ['a ZIP64 sentinel in the end record', [good], /ZIP64/, { total: 0xffff, onDisk: 0xffff }],
    ['a ZIP64 locator', [good], /ZIP64/, { zip64Locator: true }],
    ['a ZIP64 sentinel in an entry', [good, { name: 'big.dll', data: stored, compressedSize: 0xffffffff }], /ZIP64/],
    ['a multi-disk end record', [good], /multi-disk/, { disk: 1 }],
    ['an entry on another disk', [good, { name: 'far.dll', data: stored, diskStart: 1 }], /multi-disk/],
  ];
  for (const [label, entries, detail, tail] of wholeArchive) {
    test(`rejects the whole archive for ${label}, even though the requested member is fine`, async () => {
      const f = fixture(entries, tail);
      expect((await refusal(listZipMembers(f.archive))).detail).toMatch(detail);
      expect((await refusal(extractZipMembers(f.archive, [f.spec('good.dll', stored.length)]))).detail).toMatch(detail);
      expect(readdirSync(f.out)).toEqual([]);
    });
  }

  test('rejects an archive that has no end-of-central-directory record', async () => {
    const f = fixture([good]);
    writeFileSync(f.archive, randomBytes(4096));
    expect((await refusal(listZipMembers(f.archive))).detail).toMatch(/end-of-central-directory/);
  });

  const namedMember: Array<[string, TestEntry, number, RegExp]> = [
    ['an encrypted member', { name: 'm.dll', data: stored, flags: 1 }, stored.length, /encrypted/],
    ['an unsupported compression method', { name: 'm.dll', data: stored, method: 12, raw: stored }, stored.length, /unsupported compression method 12/],
    ['a requested size that differs from the central directory', { name: 'm.dll', data: stored }, stored.length + 1, /expected/],
    ['a stored member whose sizes disagree', { name: 'm.dll', data: stored, method: 0, compressedSize: stored.length + 1 }, stored.length, /inconsistent sizes/],
    ['a local header that names another member', { name: 'm.dll', data: stored, localName: 'x.dll' }, stored.length, /local header name differs/],
    ['data inflating past the central size', { name: 'm.dll', data: stored, uncompressedSize: 1000 }, 1000, /inflates beyond/],
    ['data inflating short of the central size', { name: 'm.dll', data: stored, uncompressedSize: stored.length + 500 }, stored.length + 500, /yields/],
    ['a corrupt deflate stream', { name: 'm.dll', data: deflated, raw: Buffer.concat([Buffer.from([0xff, 0xff]), randomBytes(200)]) }, deflated.length, /not a valid deflate stream/],
    ['a truncated deflate stream', { name: 'm.dll', data: deflated, raw: deflateRawSync(deflated).subarray(0, 40) }, deflated.length, /not a valid deflate stream|yields/],
  ];
  for (const [label, entry, request, detail] of namedMember) {
    test(`stops for ${label}`, async () => {
      const f = fixture([entry]);
      expect((await refusal(extractZipMembers(f.archive, [f.spec('m.dll', request)]))).detail).toMatch(detail);
      // Whatever a streaming failure left is bounded by the pinned size; checks before streaming leave nothing.
      for (const name of readdirSync(f.out)) expect(statSync(join(f.out, name)).size).toBeLessThanOrEqual(request);
    });
  }

  test('a requested size that differs from the central directory is refused before any file is created', async () => {
    const f = fixture([{ name: 'm.dll', data: stored }]);
    const error = await refusal(extractZipMembers(f.archive, [f.spec('m.dll', stored.length + 1)]));
    expect(error.detail).toBe(`m.dll is ${stored.length} bytes, expected ${stored.length + 1}`);
    expect(readdirSync(f.out)).toEqual([]);
  });

  test('a missing requested member stops the call before any member is written', async () => {
    const f = fixture([{ name: 'here.dll', data: stored }]);
    const error = await refusal(extractZipMembers(f.archive, [f.spec('here.dll', stored.length), f.spec('absent.dll', 10)]));
    expect(error.detail).toBe('missing member absent.dll');
    expect(readdirSync(f.out)).toEqual([]);
  });

  test('a directory entry is not a member that can be requested', async () => {
    const f = fixture([{ name: 'bin/', method: 0 }]);
    expect((await refusal(extractZipMembers(f.archive, [f.spec('bin/', 0)]))).detail).toMatch(/missing member/);
  });

  test('a destination that already exists is never overwritten (created exclusively)', async () => {
    const f = fixture([{ name: 'a.dll', data: stored }]);
    writeFileSync(join(f.out, 'a.dll'), 'existing');
    await expect(extractZipMembers(f.archive, [f.spec('a.dll', stored.length)])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(join(f.out, 'a.dll'), 'utf8')).toBe('existing');
  });
});

describe('T-ZIP-1 abort', () => {
  test('an abort before the first member rethrows the reason unwrapped and writes nothing', async () => {
    const f = fixture([{ name: 'a.dll', data: stored }]);
    const reason = new Error('stop now');
    await expect(extractZipMembers(f.archive, [f.spec('a.dll', stored.length)], { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(readdirSync(f.out)).toEqual([]);
  });

  test('an abort between members stops before the next member is created and rethrows the reason', async () => {
    const f = fixture([{ name: 'a.dll', data: stored }, { name: 'b.dll', data: stored }]);
    const first = join(f.out, 'a.dll'), second = join(f.out, 'b.dll'), reason = new Error('cancelled between members');
    const controller = new AbortController();
    // The signal turns aborted at the first check made after the first member is completely written: the check between members.
    const original = controller.signal.throwIfAborted.bind(controller.signal);
    controller.signal.throwIfAborted = () => { if (existsSync(first) && statSync(first).size === stored.length) controller.abort(reason); original(); };
    await expect(extractZipMembers(f.archive, [f.spec('a.dll', stored.length), f.spec('b.dll', stored.length)], { signal: controller.signal })).rejects.toBe(reason);
    expect(statSync(first).size).toBe(stored.length);
    expect(existsSync(second)).toBe(false);
  });

  test('an abort while a large member streams stops it early, leaves what was written and rethrows the reason', async () => {
    const size = 96 * 1024 * 1024;
    const f = fixture([{ name: 'big.dll', data: Buffer.alloc(size) }]);
    const target = join(f.out, 'big.dll'), reason = new Error('cancelled by job');
    const controller = new AbortController();
    const poll = setInterval(() => { if (existsSync(target) && statSync(target).size > 0) controller.abort(reason); }, 1);
    try {
      await expect(extractZipMembers(f.archive, [f.spec('big.dll', size)], { signal: controller.signal })).rejects.toBe(reason);
    } finally { clearInterval(poll); }
    expect(statSync(target).size).toBeLessThan(size);
  }, 60_000);
});
