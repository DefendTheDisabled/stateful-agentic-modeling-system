import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_CONFIG_ROOT = resolve(
  process.env.XDG_CONFIG_HOME ?? 'C:\\ai-work\\DTD\\test-home\\config',
  'opencode',
);

const IDENTITY_SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
  join(DEPLOYED_CONFIG_ROOT, 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
];

const STATE_MIGRATION_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'state-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'state-migration', 'SKILL.md'),
  join(DEPLOYED_CONFIG_ROOT, 'skills', 'state-migration', 'SKILL.md'),
];

const STATE_MANAGER_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'agent', 'state-manager.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'agents', 'state-manager.md'),
  join(DEPLOYED_CONFIG_ROOT, 'agent', 'state-manager.md'),
];

const PLAN_SHA = '358bfe53ab77c58a9cf057fe351f91947893f54441346919ccafa6b793b80a29';
const REPORT_SHA = '4ac21ee05bd08c46e01813a20ed7fe5056d15b2f967e94510f36b4b3df81737d';
const RETIRED_SEMANTIC_SHA = '485c38840d0471688534c8ae5c2689a7a5da7ecda5ee32d3cbd52b769a479883';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('CP-060 post-success instruction acceptance', () => {
  test('all identity skill copies are byte-equal and OpenCode-discoverable', () => {
    const copies = IDENTITY_SKILL_PATHS.map(path => readFileSync(path));
    expect(new Set(copies.map(bytes => sha256(bytes))).size).toBe(1);

    for (const [index, bytes] of copies.entries()) {
      const content = bytes.toString('utf8');
      const discovered = parseCp060SkillForOpenCodeDiscovery(content, IDENTITY_SKILL_PATHS[index]!);
      expect(discovered.name).toBe('sams-agent-identity-migration');
      expect(discovered.description).toContain('MUST load');
      expect(discovered.description).toContain('CP-060 Rev12 is complete');
      for (const heading of [
        'Controlling Status',
        'Exact Completed Result',
        'Evidence Authority',
        'Retired Authority',
        'Cognitive State Boundary',
        'Deployment Acceptance',
        'Response Rules',
      ]) expect(discovered.headings).toContain(heading);
    }
  });

  test('retired identity skill binds completion, evidence, and ordinary follow-up', () => {
    const content = readFileSync(IDENTITY_SKILL_PATHS[0]!, 'utf8');
    for (const clause of [
      'DO NOT rerun or roll back CP-060',
      'completed its entire structured objective in production',
      '22/3/78/35',
      '138945708124232dfe823ed767b3a551e3fe7458',
      'cp060-rev12-20260714-215646-8fb42390',
      PLAN_SHA,
      REPORT_SHA,
      RETIRED_SEMANTIC_SHA,
      'retired, stale, and non-authoritative',
      'no semantic, narrative, Performance Pattern, or profile migration',
      'ordinary state-manager governance',
      '/sams-calibrated-sqlite-migration',
      'hard-retired before argument interpretation can reach database or result-artifact access',
      'OpenCode restart and fresh session are mandatory',
    ]) expect(content).toContain(clause);

    expect(content).not.toContain('Production requires exactly two plan-digest approvals');
    expect(content).not.toContain('apply --stage production --live');
    expect(content).not.toContain('continuous manual sole-writer freeze from before prepare');
    expect(content).not.toContain('source-integrated Full verification');
  });

  test('state-migration skill copies retain normal migration while making CP-060 history non-operational', () => {
    const copies = STATE_MIGRATION_PATHS.map(path => readFileSync(path));
    expect(new Set(copies.map(bytes => sha256(bytes)))).toHaveLength(1);

    for (const bytes of copies) {
      const content = bytes.toString('utf8');
      const fenceIndex = content.indexOf('### CP-060 historical runtime fence (retired)');
      const historicalClauseIndex = content.indexOf("Rev11's unexecuted semantic design had identified");
      expect(fenceIndex).toBeGreaterThan(-1);
      expect(historicalClauseIndex).toBeGreaterThan(fenceIndex);
      expect(content).toContain('CP-060 Rev12 is complete and `APPLIED`. DO NOT rerun or roll back CP-060.');
      expect(content).toContain('none of those semantic actions ran');
      expect(content).toContain('/sams-agent-identity-migration` is an evidence/no-rerun guide');
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain("initial ingestion, session bootstrap, and fallback-reconciliation behavior remains unchanged");
      expect(content).not.toContain('future execution remains targets/snapshot-bound');
      expect(content).not.toContain('Before requesting approval of a regenerated semantic-plan digest');
      expect(content).not.toContain('is performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });

  test('state-manager prompts retire the executor exception while preserving deployed model variance', () => {
    const copies = STATE_MANAGER_PATHS.map(path => readFileSync(path, 'utf8'));
    const normalized = copies.map(content => content.replace(/^model:.*$/mu, 'model: <preserved-by-installer>'));
    expect(new Set(normalized.map(content => sha256(Buffer.from(content))))).toHaveLength(1);

    for (const content of copies) {
      expect(content).toContain('CP-060 completed and retired');
      expect(content).toContain('DO NOT rerun or roll back CP-060');
      expect(content).toContain('ordinary state-manager reasoning');
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain('OpenCode must be restarted');
      expect(content).not.toContain('prepare exact semantic authority before user approval');
      expect(content).not.toContain('performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });
});
