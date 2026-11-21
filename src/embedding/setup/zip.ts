/** Narrow reader for the pinned, digest-verified Windows engine ZIPs (CP-stm-097 §5.4 step 5): named members only,
 * stored or deflate, no encryption, ZIP64 or multi-disk. Everything is async and bounded — the end and central-directory
 * regions, then one member streamed at a time — because this runs on the shared service thread and archives reach 440 MB.
 * No CRC-32: the job's SHA-256 of every extracted file is the stronger check and follows immediately. */
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

/** `detail` names the member or rule; it never holds file content or a path outside the archive. */
export class SetupArchiveError extends Error {
  constructor(readonly cause: 'archive_layout', readonly detail: string) {
    super(`${cause}: ${detail}`);
    this.name = 'SetupArchiveError';
  }
}
export interface ZipMemberSpec { readonly name: string; readonly bytes: number; readonly destination: string }

interface Entry {
  readonly name: string; readonly flags: number; readonly method: number;
  readonly compressed: number; readonly size: number; readonly offset: number;
}
const EOCD_SIGNATURE = 0x06054b50, EOCD_LENGTH = 22, EOCD_WINDOW = EOCD_LENGTH + 0xffff;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50, CENTRAL_SIGNATURE = 0x02014b50, LOCAL_SIGNATURE = 0x04034b50;
/** The pinned archives hold a few dozen entries; refuse a central directory that would need a large allocation. */
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK = 256 * 1024;

const layout = (detail: string) => new SetupArchiveError('archive_layout', detail.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 160));

/** Reads exactly `length` bytes at `position`; a short read means the archive is truncated. */
async function readAt(handle: FileHandle, position: number, length: number, what: string): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw layout(`${what} is truncated`);
    done += bytesRead;
  }
  return buffer;
}

/** Whole-archive rules: NTFS would collide names that differ only in case, and no name may leave its folder. */
function checkName(name: string): void {
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) throw layout(`absolute member name ${name}`);
  if (name.includes('\\')) throw layout(`backslash in member name ${name}`);
  for (const part of (name.endsWith('/') ? name.slice(0, -1) : name).split('/')) {
    if (part === '' || part === '..') throw layout(`unsafe path segment in member name ${name}`);
  }
}

async function readDirectory(handle: FileHandle): Promise<{ readonly entries: ReadonlyMap<string, Entry>; readonly size: number }> {
  const size = (await handle.stat()).size;
  const tailLength = Math.min(size, EOCD_WINDOW);
  const tail = await readAt(handle, size - tailLength, tailLength, 'archive');
  let eocd = -1;
  // The record must end the file exactly: a comment may contain the signature bytes.
  for (let i = tail.length - EOCD_LENGTH; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE && i + EOCD_LENGTH + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
  }
  if (eocd < 0) throw layout('no end-of-central-directory record');
  if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === ZIP64_LOCATOR_SIGNATURE) throw layout('ZIP64 archive');
  const disk = tail.readUInt16LE(eocd + 4), directoryDisk = tail.readUInt16LE(eocd + 6);
  const onDisk = tail.readUInt16LE(eocd + 8), total = tail.readUInt16LE(eocd + 10);
  const directorySize = tail.readUInt32LE(eocd + 12), directoryOffset = tail.readUInt32LE(eocd + 16);
  if ([disk, directoryDisk, onDisk, total].includes(0xffff) || directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw layout('ZIP64 archive');
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== total) throw layout('multi-disk archive');
  if (directorySize > MAX_DIRECTORY_BYTES || directoryOffset + directorySize > size - tail.length + eocd) throw layout('central directory out of range');

  const directory = await readAt(handle, directoryOffset, directorySize, 'central directory');
  const entries = new Map<string, Entry>(), seen = new Set<string>();
  let p = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > directory.length || directory.readUInt32LE(p) !== CENTRAL_SIGNATURE) throw layout('malformed central directory');
    const nameLength = directory.readUInt16LE(p + 28);
    const end = p + 46 + nameLength + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    if (end > directory.length) throw layout('malformed central directory');
    const compressed = directory.readUInt32LE(p + 20), uncompressed = directory.readUInt32LE(p + 24);
    const entryDisk = directory.readUInt16LE(p + 34), offset = directory.readUInt32LE(p + 42);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || offset === 0xffffffff || entryDisk === 0xffff) throw layout('ZIP64 entry');
    if (entryDisk !== 0) throw layout('multi-disk archive');
    const name = directory.toString('utf8', p + 46, p + 46 + nameLength);
    checkName(name);
    if (seen.has(name.toLowerCase())) throw layout(`duplicate member name ${name}`);
    seen.add(name.toLowerCase());
    if (!name.endsWith('/')) {
      entries.set(name, { name, flags: directory.readUInt16LE(p + 8), method: directory.readUInt16LE(p + 10), compressed, size: uncompressed, offset });
    }
    p = end;
  }
  if (p !== directory.length) throw layout('malformed central directory');
  return { entries, size };
}

/** Member names (files only, not directory entries) from the central directory, validated by the whole-archive rules. */
export async function listZipMembers(archivePath: string): Promise<ReadonlySet<string>> {
  const handle = await open(archivePath, 'r');
  try { return new Set((await readDirectory(handle)).entries.keys()); } finally { await handle.close(); }
}

/** The data offset comes from the local header's own name/extra lengths, which may differ from the central ones.
 * Sizes always come from the central directory: with a data descriptor (flag bit 3) the local header carries zeros. */
async function dataStart(handle: FileHandle, entry: Entry, archiveSize: number): Promise<number> {
  const local = await readAt(handle, entry.offset, 30, 'local header');
  if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw layout(`bad local header for ${entry.name}`);
  const nameLength = local.readUInt16LE(26);
  const localName = (await readAt(handle, entry.offset + 30, nameLength, 'local header')).toString('utf8');
  if (localName !== entry.name) throw layout(`local header name differs for ${entry.name}`);
  const start = entry.offset + 30 + nameLength + local.readUInt16LE(28);
  if (start + entry.compressed > archiveSize) throw layout(`data of ${entry.name} runs past the end of the archive`);
  return start;
}

async function writeAll(file: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let done = 0; done < chunk.length;) done += (await file.write(chunk, done, chunk.length - done)).bytesWritten;
}

async function extractMember(archivePath: string, spec: ZipMemberSpec, entry: Entry, start: number, signal?: AbortSignal): Promise<void> {
  const file = await open(spec.destination, 'wx');
  let written = 0;
  const sink = async (chunks: AsyncIterable<Uint8Array>): Promise<void> => {
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      written += chunk.length;
      // Stop before writing the chunk that crosses the pinned size, so decoding never runs on past it.
      if (written > spec.bytes) throw layout(`${spec.name} inflates beyond its pinned ${spec.bytes} bytes`);
      await writeAll(file, chunk);
    }
  };
  try {
    if (entry.compressed > 0) {
      const source = createReadStream(archivePath, { start, end: start + entry.compressed - 1, highWaterMark: STREAM_CHUNK });
      if (entry.method === 8) await pipeline(source, createInflateRaw({ chunkSize: STREAM_CHUNK }), sink, { signal });
      else await pipeline(source, sink, { signal });
    }
    if (written !== spec.bytes) throw layout(`${spec.name} yields ${written} bytes, expected ${spec.bytes}`);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof SetupArchiveError) throw error;
    // zlib reports a corrupt or truncated deflate stream with a Z_ code; anything else is a file-system failure.
    if (typeof (error as { code?: unknown } | null)?.code === 'string' && (error as { code: string }).code.startsWith('Z_')) {
      throw layout(`${spec.name} is not a valid deflate stream`);
    }
    throw error;
  } finally {
    await file.close();
  }
}

/** Streams each named member into its destination (created exclusively, 'wx'); members not named are never written.
 * Every requested member is checked against the central directory first, so a missing or mismatched one stops the
 * call before any file is created. On abort the files written so far are left for the job to clean up. */
export async function extractZipMembers(archivePath: string, members: readonly ZipMemberSpec[], options: { readonly signal?: AbortSignal } = {}): Promise<void> {
  const { signal } = options;
  const handle = await open(archivePath, 'r');
  try {
    const { entries, size } = await readDirectory(handle);
    const plan: Array<{ spec: ZipMemberSpec; entry: Entry; start: number }> = [];
    for (const spec of members) {
      signal?.throwIfAborted();
      const entry = entries.get(spec.name);
      if (!entry) throw layout(`missing member ${spec.name}`);
      if (entry.flags & 1) throw layout(`encrypted member ${spec.name}`);
      if (entry.method !== 0 && entry.method !== 8) throw layout(`unsupported compression method ${entry.method} for ${spec.name}`);
      if (entry.size !== spec.bytes) throw layout(`${spec.name} is ${entry.size} bytes, expected ${spec.bytes}`);
      if (entry.method === 0 && entry.compressed !== entry.size) throw layout(`stored member ${spec.name} has inconsistent sizes`);
      plan.push({ spec, entry, start: await dataStart(handle, entry, size) });
    }
    for (const { spec, entry, start } of plan) {
      signal?.throwIfAborted();
      await extractMember(archivePath, spec, entry, start, signal);
    }
  } finally {
    await handle.close();
  }
}
