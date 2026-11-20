/**
 * CP-stm-100 C-P2 and audit finding 3: no fixed status-size aim in the state-manager template, its staging mirror or
 * the SPEC (Sean, October 24: a project's status size is its own agents' call; state-model:1491 v3).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { privateParent, skipWithout } from '../fixtures/external-material.js';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const PRIVATE_PARENT = privateParent();
const noParent = skipWithout(PRIVATE_PARENT, import.meta.path, 'staging-mirror and SPEC checks');
const PARENT = PRIVATE_PARENT.root ?? resolve(SAMS_ROOT, '..');
const STATUS_AIM = /Aim at no more than 3,000|status3K|status\s*(?:aim|≤|<=)\s*3,?000|Aim ≤\s*3,?000/iu;
const read = (path: string) => readFileSync(path, 'utf8');
const template = join(SAMS_ROOT, 'src/templates/agent/state-manager.md');
const staging = join(PARENT, 'sams-opencode-config/agents/state-manager.md');
const spec = join(PARENT, 'Artifacts_Agents/SPEC-SAMS.md');

describe('CP-stm-100: the status has no fixed size aim', () => {
  test('the canonical template\'s Status item is the directory form and names no aim', () => {
    const text = read(template);
    expect(text).toContain("2. **Status.** Maintain the `project_state` in `project-status`, titled `Project status: <project>`, as a directory");
    expect(text).toContain("The project's agents decide its size;");
    expect(text).not.toMatch(STATUS_AIM);
    // Identity's and the backbone's aims (items 1 and 4) are unchanged.
    expect(text).toContain('foundational documents. Supersede when purpose or objectives change. Aim at no more than 1,000 tokens.');
    expect(text).toContain('Aim at no more than 6,000 tokens collectively;');
  });

  test.skipIf(noParent)('the staging mirror is byte-identical to the canonical template', () => {
    expect(readFileSync(staging)).toEqual(readFileSync(template));
  });

  test.skipIf(noParent)('the SPEC names no fixed status aim; identity and backbone aims stay', () => {
    const text = read(spec);
    expect(text).not.toMatch(STATUS_AIM);
    expect(text).toContain('the size aims for identity (1K) and backbone (6K) guide curation');
  });
});
