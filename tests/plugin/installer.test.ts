import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractFrontmatterField,
  getTemplatesDir,
  installTemplates,
  TEMPLATE_MANIFEST,
} from '../../src/plugin/installer.js';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';

describe('SAMS template installer active migration-skill acceptance', () => {
  test('installer omits retired one-time skill, deploys calibrated skill, preserves model, and becomes idempotent', () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-migration-skill-installer-'));
    const configRoot = join(root, 'opencode');
    const managerPath = join(configRoot, 'agent', 'state-manager.md');
    mkdirSync(join(configRoot, 'agent'), { recursive: true });
    writeFileSync(managerPath, [
      '---',
      'description: stale disposable state-manager fixture',
      'mode: subagent',
      'model: user/custom-state-manager',
      '---',
      '',
      '# Stale fixture',
      '',
    ].join('\n'));

    try {
      const requiredMappings = [
        'agent/state-manager.md',
        'skills/sams-state-update/SKILL.md',
        'skills/sams-schema/SKILL.md',
        'skills/state-migration/SKILL.md',
        'skills/sams-calibrated-sqlite-migration/SKILL.md',
        'skills/sams-backup-restore/SKILL.md',
        'skills/sams-state-update/references/working-model-curation.md',
      ];
      expect(requiredMappings.every(source => TEMPLATE_MANIFEST.some(mapping => mapping.source === source && mapping.target === source))).toBe(true);
      expect(TEMPLATE_MANIFEST.some(mapping =>
        mapping.source === 'skills/sams-agent-identity-migration/SKILL.md' ||
        mapping.target === 'skills/sams-agent-identity-migration/SKILL.md'
      )).toBe(false);
      expect(TEMPLATE_MANIFEST.some(mapping => mapping.source === 'skills/fallback-state-update/SKILL.md')).toBe(true);
      expect(TEMPLATE_MANIFEST.some(mapping => mapping.source === 'plugin/acf-compaction.ts')).toBe(true);

      const first = installTemplates(configRoot, getTemplatesDir());
      expect(first).toHaveLength(TEMPLATE_MANIFEST.length);
      expect(first.find(result => result.target === 'agent/state-manager.md')?.action).toBe('updated');
      for (const mapping of TEMPLATE_MANIFEST) {
        expect(existsSync(join(configRoot, mapping.target))).toBe(true);
      }

      const identityPath = join(configRoot, 'skills', 'sams-agent-identity-migration', 'SKILL.md');
      expect(existsSync(identityPath)).toBe(false);

      const calibratedPath = join(configRoot, 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md');
      const calibrated = parseCp060SkillForOpenCodeDiscovery(readFileSync(calibratedPath, 'utf8'), calibratedPath);
      expect(calibrated.name).toBe('sams-calibrated-sqlite-migration');
      expect(typeof calibrated.description).toBe('string');
      expect(calibrated.description!.length).toBeGreaterThan(160);
      // CP-stm-075 C07.4: the mandatory trigger survives in sentence case.
      expect(calibrated.description).toContain('MUST load before');
      expect(calibrated.description).toContain('SQLite data migration');
      const templatesDir = getTemplatesDir();
      const installedManager = readFileSync(managerPath, 'utf8');
      const canonicalManager = readFileSync(join(templatesDir, 'agent', 'state-manager.md'), 'utf8');
      const expectedCustomManager = canonicalManager.replace(
        /^model: .*$/mu,
        'model: user/custom-state-manager',
      );
      expect(extractFrontmatterField(installedManager, 'model')).toBe('user/custom-state-manager');
      expect(installedManager).toBe(expectedCustomManager);
      for (const asset of [
        'skills/fallback-state-update/SKILL.md',
        'skills/sams-schema/SKILL.md',
        'skills/state-migration/SKILL.md',
        'skills/sams-backup-restore/SKILL.md',
      ]) {
        expect(readFileSync(join(configRoot, asset))).toEqual(readFileSync(join(templatesDir, asset)));
      }

      const second = installTemplates(configRoot, getTemplatesDir());
      expect(second).toHaveLength(TEMPLATE_MANIFEST.length);
      expect(second.every(result => result.action === 'skipped')).toBe(true);
      expect(extractFrontmatterField(readFileSync(managerPath, 'utf8'), 'model')).toBe('user/custom-state-manager');
      expect(readFileSync(managerPath, 'utf8')).toBe(expectedCustomManager);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
