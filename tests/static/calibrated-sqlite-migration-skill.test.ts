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
const SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(DEPLOYED_CONFIG_ROOT, 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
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
    expect(discovered.description).toContain('MUST load BEFORE');
    expect(content).not.toContain('/sams-agent-identity-migration');
    for (const trigger of [
      'SAMS or SQLite data migration',
      'rekey',
      'backfill',
      'identity correction',
      'multi-database data change',
    ]) expect(discovered.description).toContain(trigger);
    expect(SKILL_PATHS.slice(1)).toHaveLength(2);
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
      'Worked Lesson — CP-060 Rev12',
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
      'not a rigid template',
      'MUST NOT be reused',
    ]) expect(content).toContain(clause);
    expect(content).not.toContain('rollback from the exact afterimage');
    expect(content).not.toContain('reverse rollback');
  });

  test('lightweight eval fixture has three actionable cases', () => {
    const fixture = JSON.parse(readFileSync(join(
      STATE_MODEL_ROOT,
      'sams',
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
