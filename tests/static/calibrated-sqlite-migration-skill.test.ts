import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';

// The package's own canonical copy; the staging copy lives in the private parent and is only counted here.
const PACKAGE_ROOT = resolve(import.meta.dir, '../..');
const SKILL_PATHS = [
  join(PACKAGE_ROOT, 'src', 'templates', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(PACKAGE_ROOT, '..', 'sams-opencode-config', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
];

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('calibrated SQLite migration skill', () => {
  test('canonical copy is discoverable and below 500 lines; synchronization is a later gate', () => {
    const bytes = readFileSync(SKILL_PATHS[0]!);
    const content = bytes.toString('utf8');
    expect(content.split(/\r?\n/u).length).toBeLessThan(500);
    const discovered = parseCp060SkillForOpenCodeDiscovery(content, SKILL_PATHS[0]!);
    expect(discovered.name).toBe('sams-calibrated-sqlite-migration');
    // CP-stm-075 C07.4: sentence-case mandate and plural operation nouns; every trigger
    // family (phases and operations) is still named in the discovered description.
    expect(discovered.description).toContain('MUST load before');
    expect(content).not.toContain('/sams-agent-identity-migration');
    for (const trigger of [
      'designing, implementing, reviewing, rehearsing, or executing',
      'SAMS/SQLite data migrations',
      'rekeys',
      'backfills',
      'identity corrections',
      'repairs',
      'coordinated multi-database changes',
    ]) expect(discovered.description).toContain(trigger);
    expect(SKILL_PATHS.slice(1)).toHaveLength(1);
  });

  test('skill contains every substantive calibration boundary', () => {
    const content = readFileSync(SKILL_PATHS[0]!, 'utf8');
    for (const heading of [
      'Model the Data Before the Migration',
      'Define the Smallest Data Objective',
      'Separate Mechanics from Cognition',
      'Build an Exact Plan and Guard Set',
      'Choose Proportionate Backup and Recovery',
      'Rehearse on Disposable Copies',
      'Execute as a Resumable State Machine',
      'Minimize Writer Freeze',
      'Verify Poststate and Preserve Evidence',
      'Stop or Pivot When Assurance Becomes the Larger Hazard',
      'When Stronger Whole-DB Proof Is Warranted',
      '## 13. Completion Checklist',
    ]) expect(content).toContain(heading);

    for (const clause of [
      'Unique or irreplaceable state',
      'Regenerable derived data',
      'mechanical migration',
      'cognitive change',
      'protected-row preimages',
      'exact-case or NOCASE',
      'project UUID where applicable',
      'stable database identity, schema digest, and/or file digest',
      'Transaction rollback protects only failures detected **before commit**',
      'separately authorized, independently tested exact compensating inverse',
      'install compatible or fixed application code before opening the restored older database',
      'Built-in versioned schema migrations may then run normally at startup',
      'Physical restore proves restored prestate and integrity only',
      'fresh objective-specific preflight and authority',
      'full rehearsal is the baseline',
      'low-risk disposable/local-only change may scale rehearsal down only with explicit written rationale',
      'full evidence list below is the baseline for production or irreplaceable data',
      'PENDING → APPLIED → PENDING → APPLIED',
      '`PENDING`',
      '`APPLIED`',
      '`CONFLICT`',
      'brief final writer pause',
      'PRAGMA quick_check',
      'PRAGMA foreign_key_check',
      'multi-gigabyte',
      'higher operational risk than the bounded mutation',
      'verified full SQLite backup',
      // CP-068 C-17 / change 20: the one transferable lesson of the malformed-row
      // incident, amended onto the existing SS3 item 2 rather than opening a section beside it.
      'enumerate the **distinct** values',
    ]) expect(content).toContain(clause);
    expect(content).not.toContain('rollback from the exact afterimage');
    expect(content).not.toContain('reverse rollback');

    // CP-068 C-17 / change 21: the CP-060 worked lesson (SS13) is deleted with NO
    // replacement prose. SS1 (authority boundary) and SS3-SS11 (method) are those
    // ideas' homes, so these are verified as absences -- not re-satisfied by new text.
    for (const caseString of [
      'Worked Lesson',
      'CP-060',
      '358bfe53ab77c58a9cf057fe351f91947893f54441346919ccafa6b793b80a29',
      '22/3/78/35',
      'not a rigid template',
      'MUST NOT be reused',
    ]) expect(content).not.toContain(caseString);

    // Numbering closes with no gap: the checklist absorbs SS13 and its items survive.
    expect(content).not.toContain('## 14.');
    for (const item of [
      'Data classes and rebuild sources are explicit.',
      'Recovery substrate matches unique-data exposure.',
      'Success, failure, no-rollback, and later cognitive-work boundaries are reported plainly.',
    ]) expect(content).toContain(item);
  });

  test('lightweight eval fixture has three actionable cases', () => {
    const fixture = JSON.parse(readFileSync(join(
      PACKAGE_ROOT,
      'tests',
      'fixtures',
      'sams-calibrated-sqlite-migration-evals.json',
    ), 'utf8')) as {
      skill: string;
      version: number;
      execution_mode: string;
      behavioral_harness: boolean;
      note: string;
      cases: Array<{ id: string; prompt: string; expected_outcomes: string[] }>;
    };
    expect(fixture.skill).toBe('sams-calibrated-sqlite-migration');
    expect(fixture.version).toBe(1);
    expect(fixture.execution_mode).toBe('lightweight-manual-non-executed');
    expect(fixture.behavioral_harness).toBe(false);
    expect(fixture.note).toContain('not behavioral model executions');
    expect(fixture.cases).toHaveLength(3);
    expect(new Set(fixture.cases.map(item => item.id)).size).toBe(3);
    for (const item of fixture.cases) {
      expect(item.prompt.length).toBeGreaterThan(80);
      expect(item.expected_outcomes.length).toBeGreaterThanOrEqual(3);
      expect(item.expected_outcomes.every(outcome => outcome.length > 40)).toBe(true);
    }
  });
});
