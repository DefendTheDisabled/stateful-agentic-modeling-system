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

  test('CP-stm-082 T5: restore guidance states the active-current backfill scope without promising archived vectors or minutes', () => {
    const content = readFileSync(SKILL, 'utf8');
    expect(content).toContain('| In Backup (irreplaceable) | Excluded (generated data) |');
    expect(content).toContain('**After restore**: State entry keyword search (FTS5) works immediately. Session and file search recover as re-indexing progresses; state semantic recovery follows the backfill scope below. Completion time depends on corpus size and provider availability.');
    expect(content).toContain('- Embedding backfill regenerates vec0 vectors for current entries of active types. After normal vector-table cleanup, invalidated entries retain state/keyword data but do not regain vectors automatically.');
    expect(content).not.toContain('auto-regenerated on startup');
    expect(content).not.toContain('(typically minutes)');
    expect(readFileSync(resolve(ROOT, '../sams-opencode-config/skills/sams-backup-restore/SKILL.md'))).toEqual(readFileSync(SKILL));
  });

  test('CP-stm-082 T5/T11: restore caption is qualified and the operator script parses without execution', () => {
    const script = readFileSync(resolve(ROOT, 'scripts/restore-backup.ts'), 'utf8');
    expect(script).toContain("console.log('  • State embedding backfill targets current entries of active types; invalidated-entry vectors are not automatically restored');");
    const parser = new Bun.Transpiler({ loader: 'ts' });
    expect(parser.transformSync(script).length).toBeGreaterThan(0);
    // Confusable negative for the same parse path; no restore or CLI imports are executed.
    expect(() => parser.transformSync("console.log('unterminated);")).toThrow();
  });
});
