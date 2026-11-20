import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PACKAGE_ROOT, privateParent, skipWithout } from '../fixtures/external-material.js';

// CP-060 acceptance reads the private parent (SPEC, staging, evidence): internal-only.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path);
const STATE_MODEL_ROOT = PARENT.root ?? resolve(PACKAGE_ROOT, '..');
interface Surface {
  name: string;
  content: string;
}

function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

function parentPath(...parts: string[]): string {
  // A leading 'sams' names this package (canonically the parent's sams/ folder).
  if (parts[0] === 'sams') return join(PACKAGE_ROOT, ...parts.slice(1));
  return join(STATE_MODEL_ROOT, ...parts);
}

function between(text: string, start: string, end: string): string {
  const startIndex = text.indexOf(start);
  const endIndex = text.indexOf(end, startIndex + start.length);
  if (startIndex < 0 || endIndex < 0) {
    throw new Error(`Missing slice marker: ${start} -> ${end}`);
  }
  return text.slice(startIndex, endIndex);
}

function paragraphContaining(text: string, needle: string): string {
  const index = text.indexOf(needle);
  if (index < 0) throw new Error(`Missing paragraph marker: ${needle}`);
  const start = text.lastIndexOf('\n\n', index);
  const end = text.indexOf('\n\n', index);
  return text.slice(start < 0 ? 0 : start + 2, end < 0 ? text.length : end);
}

function skillPaths(name: string): string[] {
  return [
    parentPath('sams', 'src', 'templates', 'skills', name, 'SKILL.md'),
    parentPath('sams-opencode-config', 'skills', name, 'SKILL.md'),
  ];
}

const REMOVED_IDENTITY_SKILL_PATHS = skillPaths('sams-agent-identity-migration');

const INSTRUCTION_PATHS: Array<[string, string]> = [
  ['runtime base system instruction', parentPath('sams', 'src', 'prompts', 'system-instructions', 'base.md')],
  ['staging base system instruction', parentPath('sams-opencode-config', 'system-instructions', 'base.md')],
  ['runtime state-update system instruction', parentPath('sams', 'src', 'prompts', 'system-instructions', 'state-update.md')],
  ['staging state-update system instruction', parentPath('sams-opencode-config', 'system-instructions', 'state-update.md')],
  ['source state-manager prompt', parentPath('sams', 'src', 'templates', 'agent', 'state-manager.md')],
  ['staging state-manager prompt', parentPath('sams-opencode-config', 'agents', 'state-manager.md')],
  ...[
    'state-migration',
    'sams-state-update',
    'sams-schema',
    'sams-calibrated-sqlite-migration',
  ].flatMap(name => skillPaths(name).map((path, index) => [
    `${['source', 'staging'][index]} ${name} skill`,
    path,
  ] as [string, string])),
  ['initial migration guide', parentPath('sams-opencode-config', 'initial-migration.md')],
];

const OPERATOR_DOC_PATHS: Array<[string, string]> = [
  ['Rev12 evidence index', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'README.md')],
  ['Rev12 consumed plan approval', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'plan-approval.md')],
  ['Rev11 approval evidence', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'approval-record.md')],
  ['Rev11 retired runbook', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'prepare-runbook.md')],
  ['Rev11 retired freeze checklist', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'freeze-checklist.md')],
];

const LAUNCHER_PATHS: Array<[string, string]> = [
  ['Rev11 prepare launcher', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'run-prepare.ps1')],
  ['Rev11 production launcher', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'prepare-package', 'run-production.ps1')],
  ['Rev12 production launcher', parentPath('Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'run-production.ps1')],
];

const STALE_ACTIVE_PHRASES = [
  /eligible for future production use/iu,
  /\bmay be rerun\b/iu,
  /no one-shot prohibition/iu,
  /private deterministic executor applies/iu,
  /performed only by .*private deterministic runner/iu,
  /prepare exact semantic authority before user approval/iu,
  /future execution remains targets\/snapshot-bound/iu,
  /before requesting approval of a regenerated semantic-plan digest/iu,
];

const ACTIVE_COMMAND_LINES = [
  /(?:^|\n)\s*bun\s+run\s+[^\n]*agent-identity-(?:migration|structured-only)\.ts\s+(?:prepare|inspect|plan|rehearse|apply|verify|rollback)\b/imu,
  /(?:^|\n)\s*(?:&\s*)?\.?\\?run-(?:prepare|production)\.ps1(?:\s|$)/imu,
  /apply --stage production --live/iu,
];

function currentDocumentSurfaces(): Surface[] {
  const installation = readText(parentPath('sams-opencode-config', 'installation.md'));
  const proposal = readText(parentPath(
    'Artifacts_Agents', 'proposal', 'archived', 'CP-060-agent-identity-migration.md',
  ));
  const spec = readText(parentPath('Artifacts_Agents', 'SPEC-SAMS.md'));
  const changelog = readText(parentPath('Artifacts_Agents', 'SPEC-SAMS-changelog.md'));

  const specCurrent = [
    paragraphContaining(spec, '**v0.21.63 post-success status (controlling)**'),
    paragraphContaining(spec, '**v0.21.64 active-surface cleanup:**'),
    paragraphContaining(spec, '**CP-060 completed identity correction boundary'),
    paragraphContaining(spec, '**CP-060 completed data correction'),
    paragraphContaining(spec, '**CP-060 completed cognitive/mechanical boundary'),
    paragraphContaining(spec, 'CP-060 Rev12 applied this calibrated pattern'),
  ].join('\n\n');

  return [
    {
      name: 'installation controlling CP-060 section',
      content: between(installation, '## 8. CP-060 Post-Success Status (Controlling)', '## 9. Historical CP-060'),
    },
    {
      name: 'archived proposal controlling status and section zero',
      content: [
        paragraphContaining(proposal, '**Status**: Rev 12 — production PASS'),
        between(proposal, '## 0. Rev12 Controlling Structured-Only Completion', '## Revision History'),
      ].join('\n\n'),
    },
    { name: 'SPEC v0.21.64 active CP-060 clauses', content: specCurrent },
    {
      name: 'changelog v0.21.64 entry',
      content: between(changelog, '## v0.21.64', '## v0.21.63'),
    },
  ];
}

describe.skipIf(noParent)('CP-060 active-surface retirement inventory', () => {
  test('every active instruction and current documentary surface rejects stale authority language', () => {
    const surfaces: Surface[] = [
      ...INSTRUCTION_PATHS.map(([name, path]) => ({ name, content: readText(path) })),
      ...OPERATOR_DOC_PATHS.map(([name, path]) => ({ name, content: readText(path) })),
      ...currentDocumentSurfaces(),
    ];
    expect(surfaces).toHaveLength(24);
    expect(new Set(surfaces.map(surface => surface.name)).size).toBe(surfaces.length);

    for (const surface of surfaces) {
      for (const pattern of STALE_ACTIVE_PHRASES) {
        expect({ surface: surface.name, match: surface.content.match(pattern)?.[0] ?? null }).toEqual({
          surface: surface.name,
          match: null,
        });
      }
      for (const pattern of ACTIVE_COMMAND_LINES) {
        expect({ surface: surface.name, match: surface.content.match(pattern)?.[0] ?? null }).toEqual({
          surface: surface.name,
          match: null,
        });
      }
    }
  });

  test('generic bodies carry no CP-060 fence while the retired identity skill stays absent', () => {
    // CP-068 C-11..C-17 delete the CP-060 fence blocks from the seven generic assets.
    // The no-rerun fact is held in verified SAMS state (state-model:552 -- foundational,
    // ALWAYS_LOADED), in the archived CP, and in the committed evidence whose bytes stay
    // hash-pinned below. Shipped prompt text is not its home: SAMS installs into arbitrary
    // deployments, and a deployment that never ran CP-060 needs no fence at all.
    for (const name of [
      'state-migration',
      'sams-state-update',
      'sams-schema',
      'sams-calibrated-sqlite-migration',
    ]) {
      for (const content of skillPaths(name).map(readText)) {
        expect(content).not.toContain('/sams-agent-identity-migration');
        expect(content).not.toContain('No-Rerun Boundary');
        expect(content).not.toContain('runtime fence');
        expect(content).not.toContain('Worked Lesson');
      }
    }

    for (const path of [INSTRUCTION_PATHS[0]![1], INSTRUCTION_PATHS[1]![1], INSTRUCTION_PATHS[2]![1], INSTRUCTION_PATHS[3]![1]]) {
      const content = readText(path);
      expect(content).not.toContain('CP-060 Rev12');
      expect(content).not.toContain('No-Rerun Boundary');
    }
  });

  test('accepted CP-060 evidence bytes remain pinned and non-operational', () => {
    const evidence = [
      [
        parentPath('Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'live-plan.json'),
        '358bfe53ab77c58a9cf057fe351f91947893f54441346919ccafa6b793b80a29',
      ],
      [
        parentPath('Artifacts_Agents', 'migration', 'cp-060', 'structured-only', 'production-evidence', 'cp060-rev12-20260714-215646-8fb42390', 'post-production-integrity.md'),
        '4ac21ee05bd08c46e01813a20ed7fe5056d15b2f967e94510f36b4b3df81737d',
      ],
    ] as const;
    for (const [path, expected] of evidence) {
      expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(expected);
    }
  });

  test('one-time skill is absent from source/staging paths and installer while deployed sync remains external', () => {
    expect(REMOVED_IDENTITY_SKILL_PATHS.every(path => !existsSync(path))).toBe(true);

    const installer = readText(parentPath('sams', 'src', 'plugin', 'installer.ts'));
    expect(installer).not.toContain('skills/sams-agent-identity-migration/SKILL.md');
    expect(installer).toContain('skills/sams-calibrated-sqlite-migration/SKILL.md');

    const activeText = [
      ...INSTRUCTION_PATHS.map(([, path]) => readText(path)),
      ...OPERATOR_DOC_PATHS.map(([, path]) => readText(path)),
      ...currentDocumentSurfaces()
        .filter(surface => surface.name !== 'archived proposal controlling status and section zero')
        .map(surface => surface.content),
    ].join('\n');
    expect(activeText).not.toContain('/sams-agent-identity-migration');
  });

  test('public CLIs are retired while internal authority stays callback-only and fixture-bounded', () => {
    const rev11 = readText(parentPath('sams', 'src', 'cli', 'agent-identity-migration.ts'));
    const rev12 = readText(parentPath('sams', 'src', 'cli', 'agent-identity-structured-only.ts'));

    const rev11Public = between(
      rev11,
      'export async function runAgentIdentityCli(',
      'export async function main(',
    );
    const rev11Main = between(rev11, 'export async function main(', 'if (import.meta.main)');
    expect(rev11Public).toContain('throw new AgentIdentityValidationError(CP060_CLI_RETIRED_MESSAGE);');
    expect(rev11Public).not.toContain('parseAgentIdentityCliArgs');
    expect(rev11Public).not.toContain('executeAgentIdentityCliForInternalTest');
    expect(rev11Main).toContain('return runAgentIdentityCli();');
    expect(rev11Main).not.toContain('parseAgentIdentityCliArgs');
    expect(rev11).toContain('withCp060AgentIdentityInternalTestAuthority');
    expect(rev11).toContain('not exposed through argv, environment');
    expect(rev11).toContain('fixtureRoot: string');
    expect(rev11).toContain('internal test fixture root overlaps an approved production root');
    expect(rev11).toContain('assertCp060FixtureOnlyAuthority');
    expect(rev11).not.toContain('--internal-test-authority');

    const rev12Public = between(rev12, 'export function runStructuredOnlyCli(', 'function main()');
    const rev12Main = between(rev12, 'function main()', 'if (import.meta.main)');
    expect(rev12Public).toContain('throw new Error(CP060_STRUCTURED_ONLY_RETIRED_MESSAGE);');
    expect(rev12Public).not.toContain('parseCli');
    expect(rev12Public).not.toContain('executeStructuredOnlyCliForInternalTest');
    expect(rev12Main).toContain('runStructuredOnlyCli(Bun.argv.slice(2));');
    expect(rev12).toContain("if (argv[0] !== 'rehearse')");
    expect(rev12).toContain('No argv or environment switch can');
    expect(rev12).not.toContain('--internal-test-authority');
  });

  test('all launchers guard before authority, path, database, and artifact operations', () => {
    for (const [name, path] of LAUNCHER_PATHS) {
      const content = readText(path);
      const guardIndex = content.indexOf("throw 'CP-060 Rev12 is complete and APPLIED");
      expect({ name, guardFound: guardIndex >= 0 }).toEqual({ name, guardFound: true });

      const hazardIndexes = [
        content.indexOf('Set-StrictMode'),
        content.indexOf("$ErrorActionPreference = 'Stop'"),
        content.indexOf('Test-Path'),
        content.indexOf('Get-FileHash'),
        content.indexOf('New-Item'),
        content.indexOf('cp060-launcher-lib.ps1'),
      ].filter(index => index >= 0);
      expect(hazardIndexes.length).toBeGreaterThan(0);
      expect(guardIndex).toBeLessThan(Math.min(...hazardIndexes));
    }
  });

  test('deployment acceptance mandates restart and fresh-session verification', () => {
    const installationCurrent = currentDocumentSurfaces().find(
      surface => surface.name === 'installation controlling CP-060 section',
    )!.content;
    const evidenceIndex = readText(OPERATOR_DOC_PATHS[0]![1]);

    // CP-068 C-13 / change 6 removes the CP-060 cutover subsection from state-manager.md,
    // so restart and fresh-session acceptance are asserted only where they belong: the
    // installation guide and the operator evidence index. Those are situated operator
    // documents, not the generic prompt text that ships to every deployment.
    for (const content of [installationCurrent, evidenceIndex]) {
      expect(content).toMatch(/restart OpenCode|OpenCode (?:restart|must be restarted)/iu);
      expect(content).toContain('fresh session');
      expect(content).toContain('sams-calibrated-sqlite-migration');
    }
    expect(installationCurrent).toContain('absent from the active registry');
    expect(installationCurrent).toContain('injected system instructions state that CP-060 is complete');

    // Single-home guard: the generic prompt must still route to the calibrated skill,
    // which is what makes C-17's deletion of that skill's own cross-reference safe.
    expect(readText(parentPath('sams', 'src', 'templates', 'agent', 'state-manager.md')))
      .toContain('/sams-calibrated-sqlite-migration');
  });
});
