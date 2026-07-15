import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_CONFIG_ROOT = resolve(
  process.env.XDG_CONFIG_HOME ?? 'C:\\ai-work\\DTD\\test-home\\config',
  'opencode',
);

const REMOVED_IDENTITY_SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
  join(DEPLOYED_CONFIG_ROOT, 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
];

const CALIBRATED_SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(DEPLOYED_CONFIG_ROOT, 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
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

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('CP-060 post-success active-skill cleanup', () => {
  test('one-time identity skill is absent while calibrated skill stays equal and discoverable', () => {
    expect(REMOVED_IDENTITY_SKILL_PATHS.every(path => !existsSync(path))).toBe(true);

    const copies = CALIBRATED_SKILL_PATHS.map(path => readFileSync(path));
    expect(new Set(copies.map(bytes => sha256(bytes))).size).toBe(1);

    for (const [index, bytes] of copies.entries()) {
      const content = bytes.toString('utf8');
      const discovered = parseCp060SkillForOpenCodeDiscovery(content, CALIBRATED_SKILL_PATHS[index]!);
      expect(discovered.name).toBe('sams-calibrated-sqlite-migration');
      expect(discovered.description).toContain('MUST load BEFORE');
      expect(discovered.description).toContain('SQLite data migration');
      expect(content).not.toContain('/sams-agent-identity-migration');
    }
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
      expect(content).toContain('archived CP-060 proposal and committed production evidence');
      expect(content).toContain('no CP-060-specific migration skill remains active');
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain("initial ingestion, session bootstrap, and fallback-reconciliation behavior remains unchanged");
      expect(content).not.toContain('/sams-agent-identity-migration');
      expect(content).not.toContain('future execution remains targets/snapshot-bound');
      expect(content).not.toContain('Before requesting approval of a regenerated semantic-plan digest');
      expect(content).not.toContain('is performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });

  test('state-manager prompts route new work through calibrated guidance without expecting the removed skill', () => {
    const copies = STATE_MANAGER_PATHS.map(path => readFileSync(path, 'utf8'));
    const normalized = copies.map(content => content.replace(/^model:.*$/mu, 'model: <preserved-by-installer>'));
    expect(new Set(normalized.map(content => sha256(Buffer.from(content))))).toHaveLength(1);

    for (const content of copies) {
      expect(content).toContain('CP-060 completed and retired');
      expect(content).toContain('DO NOT rerun or roll back CP-060');
      expect(content).toContain('ordinary state-manager reasoning');
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain('OpenCode must be restarted');
      expect(content).toContain('removed one-time identity skill is absent from the active registry');
      expect(content).not.toContain('/sams-agent-identity-migration');
      expect(content).not.toContain('prepare exact semantic authority before user approval');
      expect(content).not.toContain('performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });
});
