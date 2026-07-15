import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');
const SKILL = resolve(ROOT, 'src/templates/skills/sams-state-update/SKILL.md');
const SCHEMA = resolve(ROOT, 'src/templates/skills/sams-schema/SKILL.md');

describe('CP-061 canonical state-update guidance', () => {
  test('uses schema-valid project-specific status identity without normalization writes', () => {
    const content = readFileSync(SKILL, 'utf8');
    expect(content).toContain('`subject_type: "concept"`');
    expect(content).toContain('authoritative SAMS project ID/UUID or an established stable slug for that project');
    expect(content).toContain('Preserve an existing schema-valid subject pair');
    expect(content).toContain('Do not mutate existing rows merely to normalize this guidance');
    expect(content).not.toContain('`subject_type: "project"`');

    const schema = readFileSync(SCHEMA, 'utf8');
    expect(schema).toContain('Generic project-status convention');
    expect(schema).toContain("subject_type='concept'");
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
