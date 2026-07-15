import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');

const changedArtifacts = [
  'src/plugin/installer.ts',
  'src/prompts/system-instructions/base.md',
  'src/prompts/system-instructions/onboarding.md',
  'src/prompts/system-instructions/setup.md',
  'src/prompts/system-instructions/state-update.md',
  'src/templates/agent/state-manager.md',
  'src/templates/skills/fallback-state-update/SKILL.md',
  'src/templates/skills/sams-backup-restore/SKILL.md',
  'src/templates/skills/sams-calibrated-sqlite-migration/SKILL.md',
  'src/templates/skills/sams-schema/SKILL.md',
  'src/templates/skills/sams-state-update/SKILL.md',
  'src/templates/skills/state-migration/SKILL.md',
  'tests/plugin/installer.test.ts',
  'tests/static/agent-identity-instructions.test.ts',
  'tests/static/calibrated-sqlite-migration-skill.test.ts',
  'tests/static/cp060-retirement-surfaces.test.ts',
  'tests/static/sams-backup-restore-skill.test.ts',
  'tests/static/sams-state-update-project-status.test.ts',
  'tests/static/state-management-traceability.test.ts',
  'tests/static/state-management-transition.test.ts',
] as const;

const implementedEdges = [
  { id: 'C-01', artifacts: ['src/templates/agent/state-manager.md', 'src/prompts/system-instructions/base.md', 'src/prompts/system-instructions/state-update.md', 'tests/static/state-management-transition.test.ts'] },
  { id: 'C-02', artifacts: ['src/templates/skills/sams-state-update/SKILL.md', 'tests/static/sams-state-update-project-status.test.ts'] },
  { id: 'C-07', artifacts: ['src/templates/skills/fallback-state-update/SKILL.md', 'tests/static/state-management-transition.test.ts'] },
  { id: 'C-08', artifacts: ['src/prompts/system-instructions/onboarding.md', 'src/templates/skills/state-migration/SKILL.md', 'tests/static/state-management-transition.test.ts'] },
  { id: 'C-13', artifacts: ['src/templates/skills/sams-backup-restore/SKILL.md', 'src/plugin/installer.ts', 'tests/static/sams-backup-restore-skill.test.ts', 'tests/plugin/installer.test.ts'] },
  { id: 'C-15', artifacts: ['src/templates/skills/sams-state-update/SKILL.md', 'src/templates/skills/sams-schema/SKILL.md', 'tests/static/sams-state-update-project-status.test.ts'] },
  { id: 'C-17', artifacts: ['src/templates/agent/state-manager.md', 'tests/static/agent-identity-instructions.test.ts', 'tests/static/cp060-retirement-surfaces.test.ts'] },
  { id: 'C-18', artifacts: ['src/templates/skills/sams-calibrated-sqlite-migration/SKILL.md', 'tests/static/calibrated-sqlite-migration-skill.test.ts'] },
  { id: 'C-19', artifacts: ['tests/static/cp060-retirement-surfaces.test.ts'] },
  { id: 'C-20', artifacts: ['src/templates/skills/sams-state-update/SKILL.md', 'src/templates/skills/sams-schema/SKILL.md', 'tests/static/sams-state-update-project-status.test.ts'] },
  { id: 'T-03', artifacts: ['src/prompts/system-instructions/base.md', 'src/prompts/system-instructions/state-update.md', 'src/prompts/system-instructions/setup.md', 'tests/static/state-management-transition.test.ts'] },
  { id: 'T-17', artifacts: ['tests/static/state-management-transition.test.ts'] },
  { id: 'T-19', artifacts: ['src/plugin/installer.ts', 'tests/plugin/installer.test.ts', 'tests/static/agent-identity-instructions.test.ts'] },
  { id: 'T-20', artifacts: ['tests/static/sams-state-update-project-status.test.ts'] },
  { id: 'T-21', artifacts: ['tests/static/sams-backup-restore-skill.test.ts'] },
  { id: 'T-26', artifacts: ['tests/static/calibrated-sqlite-migration-skill.test.ts', 'tests/static/sams-backup-restore-skill.test.ts'] },
  { id: 'T-27', artifacts: ['tests/static/cp060-retirement-surfaces.test.ts'] },
  { id: 'T-32', artifacts: ['tests/static/state-management-traceability.test.ts'] },
] as const;

const inheritedEvidence: Record<string, string[]> = {
  'C-03': ['tests/plugin/system-instructions.test.ts', 'tests/plugin/message.test.ts'],
  'C-04': ['tests/plugin/system-instructions.test.ts', 'tests/plugin/message.test.ts'],
  'C-05': ['tests/plugin/config-hook.test.ts', 'tests/plugin/index.test.ts'],
  'C-06': ['tests/plugin/compaction-backend.test.ts'],
  'C-09': ['tests/migration/bootstrap.test.ts'],
  'T-01': ['tests/plugin/system-instructions.test.ts'],
  'T-02': ['tests/plugin/system-instructions.test.ts', 'tests/plugin/message.test.ts'],
  'T-04': ['tests/plugin/message.test.ts'],
  'T-05': ['tests/plugin/message.test.ts'],
  'T-06': ['tests/plugin/message.test.ts'],
  'T-07': ['tests/plugin/system-instructions.test.ts'],
  'T-08': ['tests/plugin/message.test.ts'],
  'T-09': ['tests/plugin/runtime-readiness.test.ts'],
  'T-10': ['tests/plugin/compaction-backend.test.ts'],
  'T-11': ['tests/plugin/compaction-backend.test.ts', 'tests/static/state-management-transition.test.ts'],
  'T-12': ['tests/plugin/config-hook.test.ts', 'tests/plugin/index.test.ts'],
  'T-13': ['tests/migration/bootstrap.test.ts'],
  'T-29': ['tests/static/agent-identity-instructions.test.ts', 'tests/static/cp060-retirement-surfaces.test.ts', 'tests/integration/agent-identity-retirement.test.ts'],
};
const inherited = new Set<string>(Object.keys(inheritedEvidence));
const implemented = new Set<string>(implementedEdges.map(edge => edge.id));
const requirementUniverse = [
  ...Array.from({ length: 20 }, (_, i) => `C-${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 33 }, (_, i) => `T-${String(i + 1).padStart(2, '0')}`),
];

const deferredPlans: Record<string, { evidence: string[]; owner: string; gate: string }> = {
  'C-10': { evidence: ['planned global/prompt active-reference scan'], owner: 'Partition G', gate: 'global/deployed prompt cleanup' },
  'C-11': { evidence: ['planned /project-state-evolve router tests'], owner: 'Partition E/G', gate: 'deprecated router implementation' },
  'C-12': { evidence: ['planned updater discovery/restart fixtures'], owner: 'Partition I', gate: 'two restart gates' },
  'C-14': { evidence: ['planned tests/static/state-management-transition.test.ts manifest extension'], owner: 'Partition H', gate: 'approved project-root census' },
  'C-16': { evidence: ['planned source/staging/deployed equality checks'], owner: 'Partition G/J', gate: 'synchronization and SPEC commit' },
  'T-14': { evidence: ['planned tests/integration/state-management-transition.test.ts'], owner: 'Partition K', gate: 'isolated PASS/FAIL closeout rehearsal' },
  'T-15': { evidence: ['planned tests/integration/state-management-transition.test.ts'], owner: 'Partition K', gate: 'interleaving proof' },
  'T-16': { evidence: ['planned tests/integration/state-management-transition.test.ts'], owner: 'Partition K', gate: 'restart-verified config proof' },
  'T-18': { evidence: ['planned updater discovery/restart fixtures'], owner: 'Partition I/K', gate: 'soft/hard removal restarts' },
  'T-22': { evidence: ['planned source/staging/deployed equality and forbidden scan'], owner: 'Partition G/J', gate: 'all managed copies synchronized' },
  'T-23': { evidence: ['planned project-root manifest/sentinels'], owner: 'Partition H/K', gate: 'read-only census and no-content-mutation proof' },
  'T-24': { evidence: ['full bun test; bunx tsc --noEmit'], owner: 'This partition closeout / Partition K', gate: 'full suite after final audit fixes' },
  'T-25': { evidence: ['tests/static/calibrated-sqlite-migration-skill.test.ts plus future copy equality'], owner: 'Partition G/J', gate: 'canonical/staging/deployed synchronized' },
  'T-28': { evidence: ['tests/static/sams-state-update-project-status.test.ts plus future SPEC/copy equality'], owner: 'Partition G/J', gate: 'canonical/staging/deployed/SPEC synchronized' },
  'T-30': { evidence: ['planned tests/integration/state-management-transition.test.ts'], owner: 'Partition K', gate: 'disposable process isolation/sentinels' },
  'T-31': { evidence: ['planned tests/static/state-management-transition.test.ts manifest extension'], owner: 'Partition H', gate: 'authoritative immediate-child manifest' },
  'T-33': { evidence: ['planned tests/static/state-management-transition.test.ts closeout contract'], owner: 'Partition J/closeout', gate: 'C-11 and exactly-once final-result contract' },
};

describe('CP-061 canonical partition traceability', () => {
  test('every changed source and test artifact has a governing implemented edge', () => {
    const mapped = new Set(implementedEdges.flatMap(edge => edge.artifacts));
    expect(changedArtifacts.filter(path => !mapped.has(path))).toEqual([]);
    expect([...mapped].filter(path => !changedArtifacts.includes(path as typeof changedArtifacts[number]))).toEqual([]);
    for (const path of changedArtifacts) expect(existsSync(resolve(ROOT, path))).toBe(true);
  });

  test('every C/T requirement is individually implemented, inherited, or deferred with ownership', () => {
    const rows = requirementUniverse.map(id => ({
      id,
      status: implemented.has(id) ? 'implemented-this-partition' : inherited.has(id) ? 'inherited-and-reverified' : 'deferred',
      evidence: implemented.has(id) ? implementedEdges.find(edge => edge.id === id)!.artifacts : inherited.has(id) ? inheritedEvidence[id]! : deferredPlans[id]!.evidence,
      owner: implemented.has(id) ? 'canonical partition' : inherited.has(id) ? 'runtime partitions C/D' : deferredPlans[id]!.owner,
      gate: implemented.has(id) ? 'focused static/installer tests' : inherited.has(id) ? 'existing runtime tests plus final full suite' : deferredPlans[id]!.gate,
    }));
    expect(new Set(rows.map(row => row.id)).size).toBe(53);
    expect(rows.every(row => row.evidence.length > 0 && row.owner.length > 0 && row.gate.length > 0)).toBe(true);
    for (const id of ['C-11', 'T-22', 'T-30', 'T-31', 'T-33']) {
      expect(rows.find(row => row.id === id)?.status).toBe('deferred');
    }
  });

  test('does not claim later synchronization, census, retirement restarts, SPEC, or final update complete', () => {
    expect(deferredPlans['T-22']!.owner).toBe('Partition G/J');
    expect(deferredPlans['T-31']!.owner).toBe('Partition H');
    expect(deferredPlans['T-18']!.owner).toBe('Partition I/K');
    expect(deferredPlans['T-33']!.owner).toBe('Partition J/closeout');
  });
});
