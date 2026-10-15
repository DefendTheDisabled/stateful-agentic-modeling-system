import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');
const SKILL = resolve(ROOT, 'src/templates/skills/sams-state-update/SKILL.md');
const SCHEMA = resolve(ROOT, 'src/templates/skills/sams-schema/SKILL.md');

describe('CP-061 canonical state-update guidance', () => {
  test('uses schema-valid project-specific status identity without normalization writes', () => {
    // CP-stm-085 P7: the exact status defaults and the no-normalization rule are single-homed in
    // /sams-schema; the caller skill keeps only the valid-pair and separate-evolution semantics.
    const content = readFileSync(SKILL, 'utf8');
    expect(content).toContain("Use `/sams-schema`'s **Generic project-status convention** for exact defaults and subject handling.");
    expect(content).toContain('Preserve an existing valid subject pair unless correcting a diagnosed defect');
    expect(content).toContain('any correction is a separate governed evolution, not automatic migration or normalization');
    expect(content).not.toContain('`subject_type: "concept"`');
    expect(content).not.toContain('`subject_type: "project"`');
    expect(content).not.toContain('authoritative SAMS project ID/UUID');

    const schema = readFileSync(SCHEMA, 'utf8');
    expect(schema).toContain('Generic project-status convention');
    expect(schema).toContain("subject_type='concept'");
    expect(schema).toContain('authoritative SAMS project ID/UUID or established stable slug');
    expect(schema).toContain('Preserve an existing schema-valid subject pair');
    expect(schema).toContain('Guidance changes do not authorize mutation of existing rows merely for normalization');
    expect(schema).not.toContain("subject_type='project'");
  });

  test('removes ambient backend dual-write while preserving Agent Performance Dual Output', () => {
    const content = readFileSync(SKILL, 'utf8');
    expect(content).toContain('## Agent Performance: Dual Output');
    expect(content).toContain('narrative `agent_state` entry and structured `session_agents` rows');
    expect(content).toContain('not backend dual-write');
    expect(content).not.toMatch(/Principal → markdown files|Subagents → markdown files|via state-updater/iu);
  });
});
