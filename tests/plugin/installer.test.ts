import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  extractFrontmatterField,
  getTemplatesDir,
  installTemplates,
  removeFrontmatterField,
  resolveOpenCodeConfigDir,
  syncFile,
  TEMPLATE_MANIFEST,
} from '../../src/plugin/installer.js';
import { hostXdgDir } from '../../src/plugin/config.js';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';
import matter from 'gray-matter';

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
        'skills/sams-state-update/references/maintenance.md', // CP-stm-119 C5
        'skills/sams-state-update/references/evolving-state.md', // CP-stm-131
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
      // CP-stm-112: old deployed scalars replace the new bundled profile tuple.
      const canonical = matter(canonicalManager), installed = matter(installedManager);
      const { model_profiles: _profiles, model: _model, variant: _variant, ...managed } = canonical.data;
      expect(installed.data).toEqual({ ...managed, model: 'user/custom-state-manager' });
      expect(installed.content).toBe(canonical.content);
      expect(extractFrontmatterField(installedManager, 'variant')).toBeNull();
      expect(extractFrontmatterField(installedManager, 'model')).toBe('user/custom-state-manager');
      for (const asset of [
        'skills/fallback-state-update/SKILL.md',
        'skills/sams-schema/SKILL.md',
        'skills/state-migration/SKILL.md',
        'skills/sams-backup-restore/SKILL.md',
        'skills/sams-state-update/references/evolving-state.md',
      ]) {
        expect(readFileSync(join(configRoot, asset))).toEqual(readFileSync(join(templatesDir, asset)));
      }

      const second = installTemplates(configRoot, getTemplatesDir());
      expect(second).toHaveLength(TEMPLATE_MANIFEST.length);
      expect(second.every(result => result.action === 'skipped')).toBe(true);
      expect(extractFrontmatterField(readFileSync(managerPath, 'utf8'), 'model')).toBe('user/custom-state-manager');
      expect(readFileSync(managerPath, 'utf8')).toBe(installedManager);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CP-stm-092 P5: the installer keeps the user\'s model selection (model and variant)', () => {
  // These historical arms exercise scalar inheritance, not the shipped profile bundle (covered above).
  const template = '---\ndescription: Scalar manager fixture\nmode: subagent\nmodel: test/default\nvariant: xhigh\npermission:\n  bash: allow\n---\n\nScalar body\n';
  const templateModel = extractFrontmatterField(template, 'model');
  const templateVariant = extractFrontmatterField(template, 'variant');

  function withDeployed(content: string, run: (path: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'sams-p5-installer-'));
    try {
      const path = join(root, 'state-manager.md');
      writeFileSync(path, content);
      run(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const stale = (model: string, variant: string | null) => [
    '---', 'description: older state-manager', 'mode: subagent', `model: ${model}`,
    ...(variant === null ? [] : [`variant: ${variant}`]), '---', '', '# Older body', '',
  ].join('\n');

  test('the scalar fixture carries both fields (premise of these arms)', () => {
    expect(templateModel).not.toBeNull();
    expect(templateVariant).not.toBeNull();
  });

  test('an edited model and variant are both preserved; a second run is a no-op', () => {
    withDeployed(stale('anthropic/opus-5-5', 'max'), path => {
      expect(syncFile(template, path, true)).toBe('updated');
      const written = readFileSync(path, 'utf8');
      expect(extractFrontmatterField(written, 'model')).toBe('anthropic/opus-5-5');
      expect(extractFrontmatterField(written, 'variant')).toBe('max');
      expect(written).toBe(template.replace(/^model: .*$/mu, 'model: anthropic/opus-5-5').replace(/^variant: .*$/mu, 'variant: max'));
      expect(syncFile(template, path, true)).toBe('skipped');
    });
  });

  test('a changed model with no variant line gets no variant (not the template\'s)', () => {
    withDeployed(stale('anthropic/opus-5-5', null), path => {
      expect(syncFile(template, path, true)).toBe('updated');
      const written = readFileSync(path, 'utf8');
      expect(extractFrontmatterField(written, 'model')).toBe('anthropic/opus-5-5');
      expect(extractFrontmatterField(written, 'variant')).toBeNull();
      expect(written).toBe(removeFrontmatterField(template.replace(/^model: .*$/mu, 'model: anthropic/opus-5-5'), 'variant'));
      expect(syncFile(template, path, true)).toBe('skipped');
    });
  });

  test('an unedited file (template model and variant) updates to the template exactly', () => {
    withDeployed(stale(templateModel!, templateVariant!), path => {
      expect(syncFile(template, path, true)).toBe('updated');
      expect(readFileSync(path, 'utf8')).toBe(template);
      expect(syncFile(template, path, true)).toBe('skipped');
    });
  });

  test('the template model with no variant line gets the template variant back', () => {
    withDeployed(stale(templateModel!, null), path => {
      expect(syncFile(template, path, true)).toBe('updated');
      expect(readFileSync(path, 'utf8')).toBe(template);
    });
  });

  test('removeFrontmatterField touches only the frontmatter', () => {
    const doc = '---\r\nmodel: a\r\nvariant: b\r\n---\r\n\r\nvariant: body text stays\r\n';
    expect(removeFrontmatterField(doc, 'variant')).toBe('---\r\nmodel: a\r\n---\r\n\r\nvariant: body text stays\r\n');
    expect(removeFrontmatterField('no frontmatter\nvariant: x\n', 'variant')).toBe('no frontmatter\nvariant: x\n');
  });
});

describe('CP-stm-092 P6: SAMS resolves the host\'s directories', () => {
  const home = join(tmpdir(), 'p6-home');

  test('hostXdgDir follows XDG when set, else <home>/.config and <home>/.local/share; empty counts as unset', () => {
    expect(hostXdgDir('config', { XDG_CONFIG_HOME: '/xdg/config' }, home)).toBe('/xdg/config');
    expect(hostXdgDir('data', { XDG_DATA_HOME: '/xdg/data' }, home)).toBe('/xdg/data');
    expect(hostXdgDir('config', {}, home)).toBe(join(home, '.config'));
    expect(hostXdgDir('data', {}, home)).toBe(join(home, '.local', 'share'));
    expect(hostXdgDir('config', { XDG_CONFIG_HOME: '' }, home)).toBe(join(home, '.config'));
    expect(hostXdgDir('data', { XDG_DATA_HOME: '' }, home)).toBe(join(home, '.local', 'share'));
    // No platform branch: Windows variables do not redirect it.
    expect(hostXdgDir('config', { APPDATA: 'C:/Users/u/AppData/Roaming' }, home)).toBe(join(home, '.config'));
    expect(hostXdgDir('data', { LOCALAPPDATA: 'C:/Users/u/AppData/Local' }, home)).toBe(join(home, '.local', 'share'));
  });

  test('the installer config directory follows the host rule', () => {
    expect(resolveOpenCodeConfigDir({ XDG_CONFIG_HOME: '/xdg/config' })).toBe(join('/xdg/config', 'opencode'));
    expect(resolveOpenCodeConfigDir({ APPDATA: 'C:/Users/u/AppData/Roaming' })).toBe(join(homedir(), '.config', 'opencode'));
    expect(resolveOpenCodeConfigDir({ XDG_CONFIG_HOME: '' })).toBe(join(homedir(), '.config', 'opencode'));
  });
});
