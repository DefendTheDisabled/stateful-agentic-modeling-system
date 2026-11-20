import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { powerShell7, rootOf, skipWithout } from '../../fixtures/external-material.js';

const PWSH = powerShell7();
import { BROKER_CONTRACT_PATHS, compareContracts, gitBlob, readGitContract, type ReviewedDelta } from '../../../scripts/v2/broker-contract.js';
import { checkSharedRealm, type SharedRealmManifest } from '../../../scripts/v2/check-shared-realm.js';
import { copyPacketOperatorResources, PACKET_OPERATOR_RESOURCES } from '../../../scripts/v2/materialize-packet.js';

function fixture() {
  const root = createIsolatedTestDir('s04-contract'), v1 = join(root, 'live-v1'), packet = join(root, 'packet');
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(['git', '-C', v1, ...args], { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    if (run.exitCode) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  for (const path of [...BROKER_CONTRACT_PATHS, 'bun.lock']) {
    const value = path === BROKER_CONTRACT_PATHS[0] ? "export const PROTOCOL_VERSION = '1.0';\n" : `// synthetic ${path}\n`;
    for (const home of [v1, packet]) { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), value); }
  }
  git('init', '--quiet'); git('add', '--', ...BROKER_CONTRACT_PATHS, 'bun.lock');
  git('-c', 'user.name=S04 synthetic fixture', '-c', 'user.email=s04@example.invalid', 'commit', '--quiet', '-m', 'synthetic contract fixture');
  const commit = git('rev-parse', 'HEAD'), live = readGitContract(v1, commit);
  const manifest: SharedRealmManifest = { sourceCommit: commit, lockSha256: live.lockSha256, brokerContract: structuredClone(live.contract),
    files: BROKER_CONTRACT_PATHS.map(path => ({ path, gitBlob: live.contract.gitBlobs[path] })) };
  const config = { embedding_broker_enabled: true, embedding_gpu_space: 'nomic-embed-text-v1.5/fp16/tp1' };
  const check = (deltas: ReviewedDelta[] = [], packetConfig: unknown = config) => checkSharedRealm(packet, manifest, v1, commit, config, packetConfig, deltas);
  const changePacket = (path: string, text: string) => {
    writeFileSync(join(packet, path), text); const blob = gitBlob(Buffer.from(text));
    manifest.brokerContract!.gitBlobs[path] = blob; manifest.files.find(file => file.path === path)!.gitBlob = blob;
    return blob;
  };
  return { root, v1, packet, commit, live, manifest, config, check, changePacket };
}

test('S04c install: matching committed contract, lock and embedding keys permit sharing; unrelated config does not matter', () => {
  const f = fixture();
  expect(f.check()).toMatchObject({ sharingAllowed: true, failures: [] });
  expect(f.check([], { ...f.config, debug: true }).sharingAllowed).toBe(true);
  expect(f.live.contract.protocolVersion).toBe('1.0');
  expect(Object.keys(f.live.contract.gitBlobs)).toEqual([...BROKER_CONTRACT_PATHS]);
  expect(BROKER_CONTRACT_PATHS).toContain('src/embedding/broker/framing.ts');
});

test('S04c install: only exact predeclared blob-pair deltas pass, never a filename allowlist', () => {
  const f = fixture(), path = 'src/embedding/broker/runtime-root.ts';
  const packetBlob = f.changePacket(path, '// synthetic reviewed additive root key\n');
  expect(f.check().sharingAllowed).toBe(false);
  const delta = { path, v1Blob: f.live.contract.gitBlobs[path], packetBlob, reason: 'Reviewed additive root key' };
  expect(f.check([delta]).sharingAllowed).toBe(true);
  expect(f.check([{ ...delta, v1Blob: 'f'.repeat(40) }]).sharingAllowed).toBe(false);
  f.changePacket(path, '// same path, unreviewed implementation\n');
  expect(f.check([delta]).sharingAllowed).toBe(false);
  expect(compareContracts(f.live.contract, f.live.contract, [delta])).toContain(`Unreviewed contract mismatch: ${path}`);
  expect(compareContracts(f.live.contract, f.live.contract, [{ ...delta, path: '../outside' }])).toContain('Invalid or duplicate reviewed delta');
});

test('S04c install: protocol, lock, home-space and physical-byte drift each refuse, including a reviewed protocol blob', () => {
  const lock = fixture(); lock.manifest.lockSha256 = '0'.repeat(64);
  expect(lock.check().failures).toContain('Lockfile mismatch');
  const config = fixture();
  expect(config.check([], { ...config.config, embedding_gpu_space: 'different' }).failures).toContain('Computer-level embedding keys differ');
  const bytes = fixture(), path = BROKER_CONTRACT_PATHS[0];
  writeFileSync(join(bytes.packet, path), readFileSync(join(bytes.packet, path), 'utf8').replace('1.0', '1.1'));
  expect(bytes.check().failures).toContain(`Installed packet contract drift: ${path}`);
  const protocol = fixture(), packetBlob = protocol.changePacket(path, "export const PROTOCOL_VERSION = '2.0';\n");
  protocol.manifest.brokerContract!.protocolVersion = '2.0';
  expect(protocol.check([{ path, packetBlob, v1Blob: protocol.live.contract.gitBlobs[path], reason: 'Not permission to ignore protocol gates' }]).failures).toContain('PROTOCOL_VERSION mismatch');
  const live = fixture(); writeFileSync(join(live.v1, path), '// uncommitted live drift\n');
  expect(live.check().failures).toContain(`Live-v1 checkout contract drift: ${path}`);
  const missing = fixture(); delete missing.manifest.brokerContract!.gitBlobs[path];
  expect(missing.check().sharingAllowed).toBe(false);
});

test('S04c install CLI returns nonzero on mismatch and never starts broker/model code', () => {
  const f = fixture(), receipt = join(f.root, 'manifest.json'), config = join(f.root, 'home-sams.json');
  writeFileSync(receipt, JSON.stringify({ manifest: f.manifest })); writeFileSync(config, JSON.stringify(f.config));
  const run = () => Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', resolve(import.meta.dir, '../../../scripts/v2/check-shared-realm.ts'),
    f.packet, receipt, f.v1, f.commit, config, config], { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
  const good = run(); expect(good.exitCode, good.stderr.toString()).toBe(0); expect(JSON.parse(good.stdout.toString()).sharingAllowed).toBe(true);
  f.manifest.lockSha256 = '0'.repeat(64); writeFileSync(receipt, JSON.stringify(f.manifest));
  const bad = run(); expect(bad.exitCode).toBe(1); expect(JSON.parse(bad.stdout.toString()).sharingAllowed).toBe(false);
});

test('S04c operator resources copy byte-exact at the paths named by status, with self-contained checker siblings', () => {
  const root = createIsolatedTestDir('s04-operators'), source = resolve(import.meta.dir, '../../..');
  copyPacketOperatorResources(source, root);
  for (const path of PACKET_OPERATOR_RESOURCES) expect(readFileSync(join(root, path))).toEqual(readFileSync(join(source, path)));
  expect(PACKET_OPERATOR_RESOURCES).toContain('scripts/vector-audit.ts');
  expect(PACKET_OPERATOR_RESOURCES).toContain('scripts/vector-space.ts');
  expect(PACKET_OPERATOR_RESOURCES).toContain('docs/gpu-incident-diagnosis.md');
  expect(PACKET_OPERATOR_RESOURCES).toContain('docs/embedding-incident-containment.md');
  // ISC 17080 retains the dated argv evidence, not the withdrawn maintained operator.
  expect(PACKET_OPERATOR_RESOURCES).not.toContain('scripts/v2/embedding-launch-plan.ts');
  expect(existsSync(join(source, 'scripts/v2/embedding-launch-plan.ts'))).toBe(false);
});

test.skipIf(process.platform !== 'win32' || skipWithout(PWSH, import.meta.path, 'the PowerShell 7 release-check test'))('S04c release: real fixture processes, confusable prefixes, old-service identity and deletion-access controls', () => {
  const root = createIsolatedTestDir('s04-release');
  const run = Bun.spawnSync([rootOf(PWSH), '-NoProfile', '-NonInteractive', '-File', resolve(import.meta.dir, 's04-release.tests.ps1'), '-Root', root,
    '-Checker', resolve(import.meta.dir, '../../../scripts/v2/packet-release-check.ps1'), '-Image', process.execPath],
    { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe', timeout: 45000 });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  expect(JSON.parse(run.stdout.toString()).passed).toBe(18);
}, 50000);
