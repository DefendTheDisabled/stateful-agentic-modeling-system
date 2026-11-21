/** CP-stm-097 B T-LNX-1 and the Linux half of T-PLACE-7: synthetic tar.gz archives laid out like the retained b11811
 * inventory (two prefixes, relative links), assembled into one directory and placed target-before-alias. Linux only. */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { LINUX_ARCHIVE_MEMBERS, LLAMA_CPP_ARCHIVES_LINUX, LLAMA_CPP_BUILD_LINUX } from '../../../src/core/model-artifact-data.js';
import type { SetupEngine } from '../../../src/embedding/setup/catalog.js';
import { assembleLinuxEngine, placeEngine } from '../../../src/embedding/setup/place.js';
import { verifyModelArtifactSubset } from '../../../src/core/model-artifacts.js';

const linux = process.platform === 'linux';
const base = linux ? mkdtempSync('/tmp/cp097b-linux-') : '';
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });
const content = (name: string) => Buffer.from(`synthetic ${name}\n`);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const DIR = LLAMA_CPP_BUILD_LINUX.directory;
/** Regular members carry their own bytes; a link's pin is its chain's regular target, as stat follows links. */
function regularOf(name: string): string { const m = LINUX_ARCHIVE_MEMBERS.find(x => x.name === name)!; return m.link ? regularOf(m.link) : name; }
const ENGINE: SetupEngine = { provider: 'llamacpp-cuda', directory: DIR, archives: [],
  files: LINUX_ARCHIVE_MEMBERS.map(m => { const data = content(regularOf(m.name)); return { path: `${DIR}/${m.name}`, bytes: data.length, sha256: sha(data) }; }) };
let n = 0;
/** Builds both tarballs with the system tar; `mutate` edits the source tree first. */
function archives(mutate?: (root: string) => void): Map<string, string> {
  const root = join(base, `src-${n++}`);
  for (const m of LINUX_ARCHIVE_MEMBERS) {
    const path = join(root, ...m.member.split('/'));
    mkdirSync(join(path, '..'), { recursive: true });
    if (m.link) symlinkSync(m.link, path); else writeFileSync(path, content(m.name));
    if (m.name === 'llama-server') chmodSync(path, 0o755);
  }
  writeFileSync(join(root, 'llama-b11811', 'LICENSE'), 'MIT');
  writeFileSync(join(root, 'llama-b11811', 'libggml-extra.so'), 'extra');
  mutate?.(root);
  const out = new Map<string, string>();
  for (const [i, prefix] of [[0, 'llama-b11811'], [1, 'cudart-llama-b11811-bin-ubuntu-cuda-13.4-x64']] as const) {
    const archive = LLAMA_CPP_ARCHIVES_LINUX[i]!.path, path = join(root, archive);
    const result = Bun.spawnSync(['tar', '-czf', path, '-C', root, prefix]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    out.set(archive, path);
  }
  return out;
}
async function assemble(paths: Map<string, string>) {
  const staging = join(base, `staging-${n++}`), root = join(staging, 'root');
  mkdirSync(root, { recursive: true });
  await assembleLinuxEngine(ENGINE, paths, staging, root);
  return { staging, root };
}

describe.skipIf(!linux)('T-LNX-1 Linux engine assembly', () => {
  test('both prefixes map to the 36 pinned names in one directory; links stay relative; llama-server stays executable; extras are never written', async () => {
    const { root } = await assemble(archives());
    const dir = join(root, DIR);
    expect(readdirSync(dir).sort()).toEqual(LINUX_ARCHIVE_MEMBERS.map(m => m.name).sort());
    for (const m of LINUX_ARCHIVE_MEMBERS.filter(m => m.link)) expect(readlinkSync(join(dir, m.name))).toBe(m.link!);
    expect(statSync(join(dir, 'llama-server')).mode & 0o111).not.toBe(0);
    expect(statSync(join(dir, 'libcublasLt.so.13')).isFile()).toBe(true);
    expect((await verifyModelArtifactSubset(root, ENGINE.files, { receiptPaths: [] })).ok).toBe(true);
  });
  test('a missing link target and a link leaving the directory stop with archive_layout', async () => {
    await expect(assemble(archives(root => rmSync(join(root, 'llama-b11811', 'libggml.so.0.27.0'))))).rejects.toMatchObject({ code: 'archive_layout' });
    await expect(assemble(archives(root => { const p = join(root, 'llama-b11811', 'libggml.so'); rmSync(p); symlinkSync('../../etc/passwd', p); })))
      .rejects.toMatchObject({ code: 'archive_layout' });
  });
});

describe.skipIf(!linux)('T-PLACE-7 Linux placement order and resume', () => {
  async function staged() {
    const { root } = await assemble(archives());
    const check = await verifyModelArtifactSubset(root, ENGINE.files, { receiptPaths: [] });
    if (!check.ok) throw new Error('fixture');
    // Production-shaped: install.ts keys every verified stamp by name, alias names included (audit R2-07).
    return { root, stamps: new Map(check.receipt.files.map(f => [f.path.split('/').at(-1)!, f])) };
  }
  test('a fresh placement creates every link after its target, and the result verifies', async () => {
    const M = join(base, `M-${n++}`); mkdirSync(M);
    const { root, stamps } = await staged();
    await placeEngine(M, ENGINE, root, stamps);
    expect(readdirSync(join(M, DIR)).length).toBe(36);
    expect((await verifyModelArtifactSubset(M, ENGINE.files, { receiptPaths: [] })).ok).toBe(true);
  });
  test('placement interrupted between two links of one chain resumes by adding only the missing members', async () => {
    const M = join(base, `M-${n++}`); mkdirSync(join(M, DIR), { recursive: true });
    writeFileSync(join(M, DIR, 'libggml.so.0.27.0'), content('libggml.so.0.27.0'));
    symlinkSync('libggml.so.0.27.0', join(M, DIR, 'libggml.so.0'));
    const { root, stamps } = await staged();
    await placeEngine(M, ENGINE, root, stamps);
    expect(lstatSync(join(M, DIR, 'libggml.so')).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(M, DIR)).length).toBe(36);
  });
  test('a link whose missing target is a staged regular file is completed (the R2-07 positive control)', async () => {
    const M = join(base, `M-${n++}`); mkdirSync(join(M, DIR), { recursive: true });
    symlinkSync('libggml.so.0.27.0', join(M, DIR, 'libggml.so.0'));
    const { root, stamps } = await staged();
    await placeEngine(M, ENGINE, root, stamps);
    expect(readdirSync(join(M, DIR)).length).toBe(36);
    expect((await verifyModelArtifactSubset(M, ENGINE.files, { receiptPaths: [] })).ok).toBe(true);
  });
  test('an alias created before its target by another writer, and an extra library, stop with existing_differs', async () => {
    const early = join(base, `M-${n++}`); mkdirSync(join(early, DIR), { recursive: true });
    symlinkSync('libmtmd.so.0', join(early, DIR, 'libmtmd.so')); // its target libmtmd.so.0 is itself a link, not a staged file
    const one = await staged();
    await expect(placeEngine(early, ENGINE, one.root, one.stamps)).rejects.toMatchObject({ code: 'existing_differs' });
    const extra = join(base, `M-${n++}`); mkdirSync(join(extra, DIR), { recursive: true });
    writeFileSync(join(extra, DIR, 'libggml-extra.so'), 'extra');
    const two = await staged();
    await expect(placeEngine(extra, ENGINE, two.root, two.stamps)).rejects.toMatchObject({ code: 'existing_differs' });
  });
});
