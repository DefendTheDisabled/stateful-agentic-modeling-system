/**
 * CP-060 executable retirement acceptance.
 *
 * Every invocation is process-level and fixture-safe. The tests provide only
 * absent/sentinel paths and prove retirement occurs before result creation or
 * any attempt to interpret a database/plan path.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { privateParent, skipWithout } from '../fixtures/external-material.js';

const NESTED_ROOT = resolve(import.meta.dir, '..', '..');
// The PowerShell launchers live in the private parent (SAMS_TEST_PRIVATE_PARENT): those tests are internal-only.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path, 'launcher retirement tests');
const PARENT_ROOT = PARENT.root ?? resolve(NESTED_ROOT, '..');
const REV11_CLI = join(NESTED_ROOT, 'src', 'cli', 'agent-identity-migration.ts');
const REV12_CLI = join(NESTED_ROOT, 'src', 'cli', 'agent-identity-structured-only.ts');
const PREPARE_LAUNCHER = join(PARENT_ROOT, 'Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'run-prepare.ps1');
const REV11_PRODUCTION_LAUNCHER = join(PARENT_ROOT, 'Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'run-production.ps1');
const REV12_PRODUCTION_LAUNCHER = join(PARENT_ROOT, 'Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'run-production.ps1');
const RETIRED_RE = /CP-060 Rev12 is complete and APPLIED;[\s\S]*DO NOT rerun or roll back[\s\S]*CP-060/iu;
const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cp060-retired-${label}-`));
  roots.push(root);
  return root;
}

function invokeBun(entrypoint: string, argv: readonly string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, entrypoint, ...argv],
    cwd: NESTED_ROOT,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function combinedOutput(result: ReturnType<typeof Bun.spawnSync>): string {
  const decoder = new TextDecoder();
  return `${decoder.decode(result.stdout)}\n${decoder.decode(result.stderr)}`;
}

function probePowerShell(executable: string): boolean {
  const result = Bun.spawnSync({
    cmd: [executable, '-NoProfile', '-NonInteractive', '-Command', 'exit 0'],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return result.exitCode === 0;
}

function selectRunnablePowerShell(
  candidates: readonly (string | null | undefined)[],
  probe: (executable: string) => boolean = probePowerShell,
): string | null {
  const uniqueCandidates = new Set(candidates.filter(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0,
  ));
  for (const candidate of uniqueCandidates) {
    try {
      if (probe(candidate)) return candidate;
    } catch {
      // A resolvable but unspawnable alias is not a runnable executable.
    }
  }
  return null;
}

describe('CP-060 process entrypoints are permanently retired', () => {
  test('Rev11 prepare/apply/verify/rollback fail before plan, run, or result access', () => {
    const root = fixtureRoot('rev11-cli');
    const sentinelPlan = join(root, 'must-not-be-read.json');
    const absentRun = join(root, 'must-not-be-created');
    writeFileSync(sentinelPlan, 'not a plan and never parsed');

    const cases: Array<[string, string[]]> = [
      ['prepare', ['prepare', '--run-dir', absentRun, '--targets', sentinelPlan]],
      ['apply', ['apply', '--plan', sentinelPlan, '--stage', 'production', '--live']],
      ['verify', ['verify', '--plan', sentinelPlan, '--stage', 'full']],
      ['rollback', ['rollback', '--plan', sentinelPlan, '--live']],
    ];

    for (const [label, argv] of cases) {
      const result = invokeBun(REV11_CLI, argv);
      expect(result.exitCode, label).toBe(3);
      expect(combinedOutput(result), label).toMatch(RETIRED_RE);
      expect(existsSync(absentRun), label).toBe(false);
      expect(readFileSync(sentinelPlan, 'utf8'), label).toBe('not a plan and never parsed');
    }
  });

  test('Rev12 inspect/plan/rehearse/apply/verify/rollback fail before output or plan access', () => {
    const root = fixtureRoot('rev12-cli');
    const sentinelPlan = join(root, 'must-not-be-read.json');
    writeFileSync(sentinelPlan, 'not a plan and never parsed');

    for (const command of ['inspect', 'plan', 'rehearse', 'apply', 'verify', 'rollback']) {
      const resultPath = join(root, `${command}-must-not-exist.json`);
      const result = invokeBun(REV12_CLI, [
        command,
        '--live',
        '--writers-paused',
        '--plan', sentinelPlan,
        '--output', resultPath,
        '--result', resultPath,
      ]);
      expect(result.exitCode, command).toBe(1);
      expect(combinedOutput(result), command).toMatch(RETIRED_RE);
      expect(existsSync(resultPath), command).toBe(false);
      expect(readFileSync(sentinelPlan, 'utf8'), command).toBe('not a plan and never parsed');
    }
  });
});

describe.skipIf(noParent)('CP-060 PowerShell launchers are permanently retired', () => {
  // `??` falls back on ABSENCE, not on unusability: a Microsoft Store PowerShell
  // resolves fine and then fails uv_spawn with EPERM, so the fallback never fires.
  // Probe each candidate instead and take the first that actually runs.
  const powerShell = selectRunnablePowerShell([Bun.which('pwsh'), Bun.which('powershell')]);

  test('retirement throw precedes every launcher authority/path operation', () => {
    for (const [path, firstDangerousMarker] of [
      [PREPARE_LAUNCHER, ". (Join-Path $PSScriptRoot 'cp060-launcher-lib.ps1')"],
      [REV11_PRODUCTION_LAUNCHER, ". (Join-Path $PSScriptRoot 'cp060-launcher-lib.ps1')"],
      [REV12_PRODUCTION_LAUNCHER, "$ParentRoot = 'C:\\ai-work\\DTD\\state-model'"],
    ] as const) {
      const source = readFileSync(path, 'utf8');
      const guard = source.indexOf("throw 'CP-060 Rev12 is complete and APPLIED");
      expect(guard, path).toBeGreaterThan(-1);
      expect(source.indexOf(firstDangerousMarker), path).toBeGreaterThan(guard);
    }
  });

  test('all three launchers fail fixture-safely before path or artifact access', () => {
    expect(powerShell).not.toBeNull();
    const root = fixtureRoot('powershell');
    const absentRun = join(root, 'must-not-be-created');
    const zero40 = '0'.repeat(40);
    const zero64 = '0'.repeat(64);
    const cases: Array<[string, string, string[]]> = [
      ['prepare', PREPARE_LAUNCHER, ['-ApprovedPackageCommit', zero40, '-ApprovedPackageManifestSha256', zero64]],
      ['rev11-production', REV11_PRODUCTION_LAUNCHER, [
        '-RunDir', absentRun,
        '-ApprovedPlanSha256', zero64,
        '-ApprovedPackageCommit', zero40,
        '-ApprovedPackageManifestSha256', zero64,
      ]],
      ['rev12-production', REV12_PRODUCTION_LAUNCHER, []],
    ];

    for (const [label, script, args] of cases) {
      const result = Bun.spawnSync({
        cmd: [powerShell!, '-NoProfile', '-NonInteractive', '-File', script, ...args],
        cwd: root,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode, label).not.toBe(0);
      expect(combinedOutput(result), label).toMatch(RETIRED_RE);
      expect(existsSync(absentRun), label).toBe(false);
    }
  });
});
