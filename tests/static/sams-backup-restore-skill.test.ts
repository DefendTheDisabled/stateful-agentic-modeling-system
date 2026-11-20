import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { privateParent, skipWithout } from '../fixtures/external-material.js';

const ROOT = resolve(import.meta.dir, '../..');
const SKILL = resolve(ROOT, 'src/templates/skills/sams-backup-restore/SKILL.md');
const INSTALLER = resolve(ROOT, 'src/plugin/installer.ts');
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path, 'staging-mirror check');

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
    // CP-stm-087 inserts the word-coverage recovery text between the FTS5 sentence and the session/file sentence.
    expect(content).toContain('**After restore**: State entry keyword search (FTS5) works immediately. Word coverage stays exact but slower (uncached) until rebuilt.');
    // CP-stm-094 E inserts the ownership-catalog sentence between the re-indexing and backfill
    // sentences (2026-10-21 implementation audit S-T1): the retained boundaries, then the new claim.
    expect(content).toContain('Preserve unique observations; startup and tools never full-build or reinstall. Session and file search recover as re-indexing progresses;');
    expect(content).toContain('State semantic recovery follows the backfill scope below. Completion time depends on corpus size and provider availability.');
    expect(content).toContain('restored own sessions continue under the kept ownership catalog, including history from before a project move.');
    expect(content).toContain('| `session_index_directories` (session ownership and source; CP-stm-094 E) | |');
    expect(content).toContain('- Embedding backfill regenerates vec0 vectors for current entries of active types. After normal vector-table cleanup, invalidated entries retain state/keyword data but do not regain vectors automatically.');
    expect(content).not.toContain('auto-regenerated on startup');
    expect(content).not.toContain('(typically minutes)');
  });

  test.skipIf(noParent)('CP-stm-082 T5: the staging mirror of the backup and restore skill is byte-identical', () => {
    expect(readFileSync(join(PARENT.root!, 'sams-opencode-config/skills/sams-backup-restore/SKILL.md'))).toEqual(readFileSync(SKILL));
  });

  test('CP-stm-082 T5/T11: restore caption is qualified and the operator script parses without execution', () => {
    const script = readFileSync(resolve(ROOT, 'scripts/restore-backup.ts'), 'utf8');
    expect(script).toContain("console.log('  • State embedding backfill targets current entries of active types; invalidated-entry vectors are not automatically restored');");
    const parser = new Bun.Transpiler({ loader: 'ts' });
    expect(parser.transformSync(script).length).toBeGreaterThan(0);
    // Confusable negative for the same parse path; no restore or CLI imports are executed.
    expect(() => parser.transformSync("console.log('unterminated);")).toThrow();
  });
  test('CP-stm-087: observations count toward backup, word coverage is regenerable and rebuilt only by the authorized external procedure', () => {
    const content = readFileSync(SKILL, 'utf8');
    // CP-stm-113: the counter also rises on recorded file_search calls (appendFileSearchObservation) and file-search retention rollups (retainBatch).
    expect(content).toContain('backup-relevant changes, including search/fetch observations, `file_search` call records and file-search retention rollups, even without a state edit, have not reached a recorded backup. Normal due/rotation rules still apply, not one backup per search.');
    expect(content).toContain('| `search_observations` + `search_observation_meta`; `search_cov_state` disable intent and the word-match hooks |');
    expect(content).toContain('`--build-search-coverage`, then `--verify-search-coverage` (READY)');
    expect(content).toContain('data-only permission does not cover reinstall');
    expect(content).toContain('- Word coverage follows the authorized external maintenance procedure above, not automatic startup repair.');
    expect(content).not.toContain("state changes exist that haven't been backed up yet");
  });
});