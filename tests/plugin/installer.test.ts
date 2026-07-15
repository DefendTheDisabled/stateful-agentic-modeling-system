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

describe('SAMS template installer migration-skill acceptance', () => {
  test('installer deploys and discovers migration skills, preserves model, and becomes idempotent', () => {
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
        'skills/sams-agent-identity-migration/SKILL.md',
        'skills/sams-calibrated-sqlite-migration/SKILL.md',
      ];
      expect(requiredMappings.every(source => TEMPLATE_MANIFEST.some(mapping => mapping.source === source && mapping.target === source))).toBe(true);
      expect(TEMPLATE_MANIFEST.some(mapping => mapping.source === 'skills/fallback-state-update/SKILL.md')).toBe(true);
      expect(TEMPLATE_MANIFEST.some(mapping => mapping.source === 'plugin/acf-compaction.ts')).toBe(true);

      const first = installTemplates(configRoot, getTemplatesDir());
      expect(first).toHaveLength(TEMPLATE_MANIFEST.length);
      expect(first.find(result => result.target === 'agent/state-manager.md')?.action).toBe('updated');
      for (const mapping of TEMPLATE_MANIFEST) {
        expect(existsSync(join(configRoot, mapping.target))).toBe(true);
      }

      const identityPath = join(configRoot, 'skills', 'sams-agent-identity-migration', 'SKILL.md');
      const identity = parseCp060SkillForOpenCodeDiscovery(readFileSync(identityPath, 'utf8'), identityPath);
      expect(identity.name).toBe('sams-agent-identity-migration');
      expect(typeof identity.description).toBe('string');
      expect(identity.description!.length).toBeGreaterThan(80);
      expect(identity.description).toContain('CP-060');
      const identityContent = readFileSync(identityPath, 'utf8');
      expect(identityContent).toContain('DO NOT rerun or roll back CP-060');
      expect(identityContent).toContain('ordinary state-manager governance');
      expect(identityContent).toContain('OpenCode restart and fresh session are mandatory');

      const calibratedPath = join(configRoot, 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md');
      const calibrated = parseCp060SkillForOpenCodeDiscovery(readFileSync(calibratedPath, 'utf8'), calibratedPath);
      expect(calibrated.name).toBe('sams-calibrated-sqlite-migration');
      expect(typeof calibrated.description).toBe('string');
      expect(calibrated.description!.length).toBeGreaterThan(160);
      expect(calibrated.description).toContain('MUST load BEFORE');
      expect(calibrated.description).toContain('SQLite data migration');
      expect(extractFrontmatterField(readFileSync(managerPath, 'utf8'), 'model')).toBe('user/custom-state-manager');

      const second = installTemplates(configRoot, getTemplatesDir());
      expect(second).toHaveLength(TEMPLATE_MANIFEST.length);
      expect(second.every(result => result.action === 'skipped')).toBe(true);
      expect(extractFrontmatterField(readFileSync(managerPath, 'utf8'), 'model')).toBe('user/custom-state-manager');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
