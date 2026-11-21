import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { assertMemberPath, assertSameNativeGeneration, nativePackageEntries, PACKET_BUN_SHA256,
  readPacketManifest, verifyInstalledPacket, type VerifiableManifest } from '../../../scripts/v2/verify-packet.js';
import { copyTree, inventory, PACKET_HOST_STORE_CONTRACT } from '../../../scripts/v2/materialize-packet.js';
import { BULK_COLUMNS } from '../../../src/host/v2/session-db.js';
import { FUNNEL_COLUMNS } from '../../../src/host/v2/console-funnel.js';
import { SAMS_PACKAGE_VERSION } from '../../../src/constants.js';
import { version } from '../../../package.json';

const hash = (content: Uint8Array | string) => createHash('sha256').update(content).digest('hex');
const blob = (content: Uint8Array) => createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex');
test('packet source version mirrors authoritative package metadata', () => {
  expect(SAMS_PACKAGE_VERSION).toBe(version);
});

test('cutover manifest binds qualified Core and P7 while keeping the console part-table dependency conditional', () => {
  const contract = PACKET_HOST_STORE_CONTRACT;
  expect(contract.corePin).toBe('f7ff6e2220898cb286b7dedc1a617ee459554bc0');
  expect(contract.tables).toBe(BULK_COLUMNS);
  expect(Object.hasOwn(contract.tables, 'session_part')).toBe(false);
  expect(contract.conditionalTables?.console).toBe(FUNNEL_COLUMNS);
  expect(contract.conditionalTables?.console.session_part).toEqual(['message_id', 'ordinal', 'type', 'data']);
  expect(contract.uses.some(use => use.startsWith('P7:'))).toBe(true);
  expect(contract.indexing).not.toContain('deferred');
});

function fixture() {
  const home = createIsolatedTestDir('cp107-packet-verifier'), root = join(home, 'packet with spaces');
  const values = { 'server.ts': 'export default {};\n', 'src/owned.ts': 'export const fixture = 1;\n',
    'node_modules/onnxruntime-node/package.json': '{"name":"onnxruntime-node","version":"fixture"}\n',
    'node_modules/onnxruntime-node/bin/fixture.dll': 'synthetic native bytes, never loaded\n' };
  const files = Object.entries(values).map(([path, value]) => {
    const physical = join(root, path); mkdirSync(resolve(physical, '..'), { recursive: true }); writeFileSync(physical, value);
    const bytes = readFileSync(physical);
    return { path, sha256: hash(bytes), size: bytes.byteLength, ...(!path.startsWith('node_modules/') ? { gitBlob: blob(bytes) } : {}) };
  });
  const manifest: VerifiableManifest = { sourceCommit: 'a'.repeat(40), lockSha256: 'b'.repeat(64), files,
    runtime: { version: '1.4.2', sha256: PACKET_BUN_SHA256 }, nativePackages: nativePackageEntries(files) };
  return { home, root, manifest };
}

test('D12 verifier accepts a plain relocated copy, complete dependency closure and raw Git blobs', async () => {
  const { home, root, manifest } = fixture(), relocated = join(home, 'relocated');
  cpSync(root, relocated, { recursive: true });
  const original = await verifyInstalledPacket(root, manifest), copy = await verifyInstalledPacket(relocated, manifest);
  expect(copy).toEqual({ ...original, root: relocated });
  expect(copy.files).toBe(4); expect(copy.gitBlobs).toBe(2); expect(copy.nativePackages).toBe(1);
  expect(inventory(relocated)).toMatchObject({ files: 4, links: 0, rootPackageJson: false, rootTsconfig: false });
}, 20000);

test('D12 verifier rejects same-size content drift rather than trusting size or name', async () => {
  const { root, manifest } = fixture(), path = join(root, 'src/owned.ts');
  writeFileSync(path, readFileSync(path, 'utf8').replace('= 1', '= 2'));
  await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow('content drift');
}, 15000);

test('D12 verifier rejects missing, extra and equal-count wrong-name closures', async () => {
  for (const mode of ['missing', 'extra', 'renamed'] as const) {
    const { root, manifest } = fixture();
    if (mode === 'missing') unlinkSync(join(root, 'src/owned.ts'));
    if (mode === 'extra') writeFileSync(join(root, 'src/extra.ts'), 'fixture');
    if (mode === 'renamed') renameSync(join(root, 'src/owned.ts'), join(root, 'src/confusable.ts'));
    await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow('file closure differs');
  }
}, 20000);

test('D12 verifier rejects unexpected empty directories, including nested ones', async () => {
  for (const member of ['extra-empty-directory', 'src/extra-empty-directory']) {
    const { root, manifest } = fixture();
    mkdirSync(join(root, member));
    await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow(`Unexpected packet directory: ${member}`);
  }
}, 15000);

test('D12 materializer copies declared file ancestors without shipping unused empty directories', async () => {
  const { home, root, manifest } = fixture(), destination = join(home, 'copy-without-empty-directories');
  mkdirSync(join(root, 'empty-source-directory'));
  mkdirSync(join(root, 'src/empty-source-directory'));
  copyTree(root, destination);
  expect(existsSync(join(destination, 'empty-source-directory'))).toBe(false);
  expect(existsSync(join(destination, 'src/empty-source-directory'))).toBe(false);
  expect((await verifyInstalledPacket(destination, manifest)).files).toBe(4);
}, 15000);

test('D12 verifier rejects root package/tsconfig even when a manifest declares their bytes', async () => {
  for (const name of ['package.json', 'tsconfig.json']) {
    const { root, manifest } = fixture(), bytes = Buffer.from('{}\n'); writeFileSync(join(root, name), bytes);
    manifest.files.push({ path: name, sha256: hash(bytes), size: bytes.length });
    await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow('Forbidden root file');
  }
}, 15000);

test('D12 verifier rejects incorrect owned Git provenance even when file SHA/size match', async () => {
  const { root, manifest } = fixture(); manifest.files[0].gitBlob = 'c'.repeat(40);
  await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow('Git blob drift');
}, 15000);

test('D12 verifier rejects native-entry metadata not derived from every declared package file', async () => {
  const { root, manifest } = fixture(); manifest.nativePackages![0].files.pop();
  await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow('Native-package entries');
  const b = fixture(); b.manifest.nativeGenerationSha256 = '0'.repeat(64);
  await expect(verifyInstalledPacket(b.root, b.manifest)).rejects.toThrow('Native-generation digest');
});

test('D12 generation comparison permits JavaScript/source change but rejects lock or native-byte change', () => {
  const { manifest } = fixture(), javascript = structuredClone(manifest);
  javascript.sourceCommit = 'c'.repeat(40); javascript.files[0].sha256 = 'd'.repeat(64);
  expect(() => assertSameNativeGeneration([manifest, javascript])).not.toThrow();
  const lock = structuredClone(manifest); lock.lockSha256 = 'e'.repeat(64);
  expect(() => assertSameNativeGeneration([manifest, lock])).toThrow('native dependency generation');
  const native = structuredClone(manifest); native.files.find(file => file.path.endsWith('.dll'))!.sha256 = 'f'.repeat(64);
  expect(() => assertSameNativeGeneration([manifest, native])).toThrow('native dependency generation');
  expect(() => assertSameNativeGeneration([])).toThrow();
});

test('packet-f tokenizers package joins the complete dependency generation, including any native files but not a namesake', () => {
  const member = (path: string) => ({ path, size: 1, sha256: 'a'.repeat(64) });
  const files = ['node_modules/@huggingface/tokenizers/package.json', 'node_modules/@huggingface/tokenizers/dist/tokenizers.mjs',
    'node_modules/@huggingface/tokenizers/dist/fixture.wasm', 'node_modules/@huggingface/tokenizers-extra/dist/not-member.mjs'].map(member);
  const groups = nativePackageEntries(files);
  expect(groups.map(group => group.path)).toEqual(['node_modules/@huggingface/tokenizers']);
  expect(groups[0].files.map(file => file.path)).toEqual(files.slice(0, 3).map(file => file.path).sort());
  const manifest = { sourceCommit: 'b'.repeat(40), lockSha256: 'c'.repeat(64), files,
    runtime: { version: '1.4.2', sha256: PACKET_BUN_SHA256 } };
  const changed = structuredClone(manifest); changed.files[1].sha256 = 'd'.repeat(64);
  expect(() => assertSameNativeGeneration([manifest, changed])).toThrow('native dependency generation');
});

test('D12 member validation refuses escape/credential paths before reads and accepts ordinary relative paths', () => {
  expect(() => assertMemberPath('src/a folder/file.ts')).not.toThrow();
  for (const path of ['../outside', 'C:/outside', '/outside', 'src\\outside', 'src//file', 'src/./file', 'src/auth.json', 'src/.env']) {
    expect(() => assertMemberPath(path)).toThrow('Unsafe or excluded packet member');
  }
});

test('D12 verifier refuses duplicate case-confusable entries and wrong runtime identity', async () => {
  const a = fixture(); a.manifest.files.push({ ...a.manifest.files[0], path: 'SERVER.ts' });
  await expect(verifyInstalledPacket(a.root, a.manifest)).rejects.toThrow('Duplicate packet member');
  const b = fixture(); b.manifest.runtime.sha256 = '0'.repeat(64);
  await expect(verifyInstalledPacket(b.root, b.manifest)).rejects.toThrow('identity/runtime');
});

test('D12 no-reparse path rejects an actual owned junction/symlink instead of following its target', async () => {
  const { home, root, manifest } = fixture(), target = join(home, 'owned-link-target'); mkdirSync(target);
  symlinkSync(target, join(root, 'linked-directory'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(verifyInstalledPacket(root, manifest)).rejects.toThrow(/reparse|link/i);
}, 15000);

test('D12 standalone CLI reads an external envelope, uses no build-tree imports and enforces pinned Bun', async () => {
  const { home, root, manifest } = fixture(), external = join(home, 'packet-manifest.json');
  writeFileSync(external, JSON.stringify({ manifest })); expect(readPacketManifest(external)).toEqual(manifest);
  const script = resolve(import.meta.dir, '../../../scripts/v2/verify-packet.ts');
  copyFileSync(script, join(root, 'verify-packet.ts'));
  const content = readFileSync(join(root, 'verify-packet.ts'));
  manifest.files.push({ path: 'verify-packet.ts', sha256: hash(content), size: content.length, gitBlob: blob(content) });
  writeFileSync(external, JSON.stringify({ manifest }));
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', join(root, 'verify-packet.ts'), external, root],
    { env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdout: 'pipe', stderr: 'pipe' });
  if (Bun.version === '1.4.2') { expect(child.exitCode).toBe(0); expect(JSON.parse(child.stdout.toString()).verified).toBe(true); }
  else { expect(child.exitCode).not.toBe(0); expect(child.stderr.toString()).toContain('manifest-pinned Bun 1.4.2'); }
}, 20000);

test('D12 register enumerates exactly all72 CP ledger/register rows and ships the copy/verify/owner handoff', () => {
  const register = readFileSync(resolve(import.meta.dir, '../../../packet/v2/REGISTER.md'), 'utf8');
  const rows = [...Array.from({ length: 36 }, (_, i) => `C${i + 1}`),
    ...Array.from({ length: 20 }, (_, i) => `SAMS-${String(i + 1).padStart(2, '0')}`), 'NOTICE-01', 'NOTICE-02', 'HOUSE-08', 'CACHE-07',
    ...Array.from({ length: 5 }, (_, i) => `Census S0${i + 1}`), 'ENV-08', 'ENV-16', 'ENV-17', 'ENV-24', 'U-19', 'U-22', 'U-36'];
  expect(rows).toHaveLength(72);
  for (const row of rows) expect(register.split('\n').filter(line => line.startsWith(`| ${row} |`))).toHaveLength(1);
  for (const name of ['P7', 'S04', 'T10/Q1', 'operator_change', 'F2', 'F3', 'S2', 'missing-ID', 'Fresh', 'Temperature', 'S14', 'debug']) expect(register).toContain(name);
  const install = readFileSync(resolve(import.meta.dir, '../../../packet/v2/INSTALL.md'), 'utf8');
  for (const name of ['"plugins"', 'verify-packet.ts', '--compare-native', 'h4/owner.json', 'service restart', 'Do not run v1']) expect(install).toContain(name);
});
