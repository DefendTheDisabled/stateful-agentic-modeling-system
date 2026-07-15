import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');
const SKILL = resolve(ROOT, 'src/templates/skills/sams-backup-restore/SKILL.md');
const INSTALLER = resolve(ROOT, 'src/plugin/installer.ts');

describe('CP-061 canonical backup and restore guidance', () => {
  test('states truthful RPO and separates startup schema migration from custom retry authority', () => {
    const content = readFileSync(SKILL, 'utf8');
    expect(content).toContain('A restore returns SAMS to the selected backup point');
    expect(content).toContain('later state is not guaranteed by markdown mirroring');
    expect(content).toMatch(/install compatible or fixed code before opening the restored older database/iu);
    expect(content).toContain('Built-in versioned schema migrations may then run normally at startup');
    expect(content).toContain('proves restored prestate and integrity only');
    expect(content).toContain('fresh objective-specific preflight and authority');
    expect(content).not.toMatch(/dual-write protocol .*preserves content/iu);
    expect(content).toContain('never grants automatic retry authority');
    expect(content).not.toMatch(/restore (?:proves|establishes) (?:a )?(?:custom\/manual\/calibrated )?migration PASS/iu);
  });

  test('installer manages backup skill', () => {
    const installer = readFileSync(INSTALLER, 'utf8');
    expect(installer).toContain("source: 'skills/sams-backup-restore/SKILL.md'");
    expect(installer).toContain("target: 'skills/sams-backup-restore/SKILL.md'");
  });
});
