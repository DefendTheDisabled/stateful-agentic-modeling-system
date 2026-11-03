/**
 * CP-stm-109 text candidate, package C4: sentences whose duties must survive deleting prompt text that tool
 * descriptions already carry. The behavioural set has no maintenance case, so these pins guard the kept duties
 * (Gate 1 review F15; state-model:1450). They pin wording, not behaviour: a reworded sentence that keeps its duty
 * re-pins here, with the reason in the commit.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C4: maintenance mode keeps its boundary, default and report (state-model:1450)', () => {
  test('purpose: genuine recovery/correction only', () => {
    expect(manager).toContain('use it only for genuine recovery/correction, never routine state evolution.');
  });
  test('no default per-operation approval prompt', () => {
    expect(manager).toContain('By default it runs without a per-operation approval prompt, including in unattended runs');
  });
  test('a successful edit is reported as a maintenance edit', () => {
    expect(manager).toContain('After a successful maintenance edit, report it as a maintenance edit and include the audit id when available.');
  });
  test('the reason requirement stays', () => {
    expect(manager).toContain('Provide a mandatory `reason`');
  });
});

describe('CP-stm-109 C4: the type/section re-derivation rule survives in one sentence (review finding 1)', () => {
  test('explicit values win; a stored value that differs from the old derivation is kept; a section change alone can re-derive', () => {
    expect(manager).toContain('an `injection_priority` or `foundational` you pass wins; otherwise SAMS keeps a stored value that differs from what the old type and section would derive (a deliberate pin)');
    expect(manager).toContain('so a section change alone can change `injection_priority`.');
  });
});

describe('CP-stm-109 C4: the duplicate check is named where the deleted AUDN section used to define it', () => {
  test('no bare AUDN acronym remains; skip_audn keeps its parameter name', () => {
    expect(manager).not.toMatch(/\bAUDN\b/u);
    expect(manager).toContain('If its duplicate check returns MERGE_SUGGESTED');
  });
});
