import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_ROOT = resolve(STATE_MODEL_ROOT, '..', 'test-home', 'config', 'opencode');
const REMOVED_IDENTITY_SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-agent-identity-migration', 'SKILL.md'),
];

const CALIBRATED_SKILL_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-calibrated-sqlite-migration', 'SKILL.md'),
];

const STATE_MIGRATION_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'state-migration', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'state-migration', 'SKILL.md'),
  join(DEPLOYED_ROOT, 'skills', 'state-migration', 'SKILL.md'),
];

const STATE_MANAGER_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'agent', 'state-manager.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'agents', 'state-manager.md'),
  join(DEPLOYED_ROOT, 'agent', 'state-manager.md'),
];

const SAMS_SCHEMA_PATHS = [
  join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', 'sams-schema', 'SKILL.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'skills', 'sams-schema', 'SKILL.md'),
  join(DEPLOYED_ROOT, 'skills', 'sams-schema', 'SKILL.md'),
];

const CP066_CURRENT_GOVERNED_PATHS = [
  ...STATE_MIGRATION_PATHS,
  ...STATE_MANAGER_PATHS,
  ...SAMS_SCHEMA_PATHS,
  join(STATE_MODEL_ROOT, 'sams', 'src', 'plugin', 'tools.ts'),
  join(STATE_MODEL_ROOT, 'sams', 'src', 'plugin', 'mcp-bridge.ts'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'initial-migration.md'),
  join(STATE_MODEL_ROOT, 'sams-opencode-config', 'tool-access-matrix.md'),
  join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'),
];

function withoutModelLine(content: string): string {
  return content.split(/(?<=\n)/u).filter(line => !/^model:/u.test(line)).join('');
}

describe('CP-060 post-success active-skill cleanup', () => {
  test('one-time identity skill is absent while source and staging calibrated copies stay discoverable', () => {
    expect(REMOVED_IDENTITY_SKILL_PATHS.every(path => !existsSync(path))).toBe(true);

    const copies = CALIBRATED_SKILL_PATHS.map(path => readFileSync(path));
    for (const [index, bytes] of copies.entries()) {
      const content = bytes.toString('utf8');
      const discovered = parseCp060SkillForOpenCodeDiscovery(content, CALIBRATED_SKILL_PATHS[index]!);
      expect(discovered.name).toBe('sams-calibrated-sqlite-migration');
      expect(discovered.description).toContain('MUST load BEFORE');
      expect(discovered.description).toContain('SQLite data migration');
      expect(content).not.toContain('/sams-agent-identity-migration');
    }
  });

  test('three state-migration copies are exact and the Agent-State annex is generalized', () => {
    const copies = STATE_MIGRATION_PATHS.map(path => readFileSync(path));
    expect(copies[1]).toEqual(copies[0]);
    expect(copies[2]).toEqual(copies[0]);
    for (const bytes of copies) {
      const content = bytes.toString('utf8');
      // CP-068 C-16: the annex keeps its general method and sheds one deployment's case record.
      expect(content).toContain('## First-Time Legacy-Markdown Agent-State Annex');
      expect(content).not.toContain('Historical CP-060 Evidence');
      expect(content).not.toContain('### CP-060 historical runtime fence (retired)');
      expect(content).not.toContain("Rev11's unexecuted semantic design had identified");
      expect(content).not.toContain('none of those semantic actions ran');
      // change 17 generalizes in place rather than deleting -- both lessons appear nowhere else.
      expect(content).toContain('### Newly introduced agents');
      expect(content).toContain("Build a newly introduced agent's profile from evidence about that agent.");
      expect(content).toContain('including before a synthesized profile exists');
      expect(content).not.toContain('### Partner-GPT fresh');
      // change 16 states the action and drops the two-agent roster.
      expect(content).toContain('the agent the claim is about, which may differ from the agent that wrote it');
      expect(content).not.toContain('Opus-derived performance evidence may transfer');
      // Single-home guards (CP-068 SS5): these carry what the generalization no longer states in full.
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain('Inventory every relevant structured row');
      expect(content).toContain('all-nine-field protected structured preimages');
      expect(content).toContain('preflight-manifest');
      expect(content).toContain('INSERT INTO project_meta (key, value) VALUES (?, ?)');
      expect(content).toContain('state-migration-h1-h3-v1');
      expect(content).toContain('Independently Evidenced Pre-CP-066 Legacy/No-Manifest Runs');
      expect(content).not.toContain('migration_source_files');
      expect(content).not.toContain('model_used');
      expect(content).not.toContain('/sams-agent-identity-migration');
      expect(content).not.toContain('future execution remains targets/snapshot-bound');
      expect(content).not.toContain('Before requesting approval of a regenerated semantic-plan digest');
      expect(content).not.toContain('is performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });

  test('state-manager managed bodies match except the intentional deployed model and route new work correctly', () => {
    const copies = STATE_MANAGER_PATHS.map(path => readFileSync(path, 'utf8'));
    expect(withoutModelLine(copies[1]!)).toBe(withoutModelLine(copies[0]!));
    expect(withoutModelLine(copies[2]!)).toBe(withoutModelLine(copies[0]!));
    expect(copies[0]).toContain('model: openai/gpt-5.5');
    expect(copies[1]).toContain('model: openai/gpt-5.5');
    expect(copies[2]).toContain('model: openai/gpt-5.6-terra');
    for (const content of copies) {
      // CP-068 C-13 / change 6: the CP-060 cutover subsection is gone; only the two
      // action-level routing clauses survive, and they are a SS5 single-home guard.
      expect(content).not.toContain('CP-060 completed and retired');
      expect(content).not.toContain('DO NOT rerun or roll back CP-060');
      expect(content).not.toContain('OpenCode must be restarted');
      expect(content).not.toContain('removed one-time identity skill is absent from the active registry');
      expect(content).toContain('/sams-calibrated-sqlite-migration');
      expect(content).toContain('Use `/state-migration` for initial ingestion, bootstrap, and fallback reconciliation.');

      // change 4: identity is sourced from the session/delegation record, never from prose;
      // agent_role is admitted against the bounded vocabulary or written NULL.
      expect(content).not.toContain('otherwise derive agent_id, agent_role, task_type, quality_rating, and notes from the narrative content');
      expect(content).toContain('source `agent_id` from the session and delegation record (`session_info`, `delegation_events.callee_agent_id`)');
      expect(content).toContain('set `agent_role` to a framework-established role when the vocabulary in `/sams-schema` admits it and NULL otherwise');
      expect(content).toContain('`task_type`, `task_description`, `quality_rating`, `notes`');
      expect(content).toContain("Where an agent's identity cannot be established, write the narrative entry and the rows you can, and report the gap.");
      expect(content).toContain('surface the discrepancy for resolution and insert that row once the identity is resolved');

      // change 5: the compatibility sentence goes; the storage-normalisation sentence is the
      // single home of that fact and is what lets changes 23's ten schemas omit it.
      expect(content).not.toContain('temporary legacy SAMS role token');
      expect(content).toContain('The plugin translates the actor type to storage enum (`agent`) before INSERT.');

      expect(content).toContain('one exact insert-once `migration_manifest` statement');
      expect(content).toContain('preflight-manifest');
      expect(content).not.toContain('/sams-agent-identity-migration');
      expect(content).not.toContain('prepare exact semantic authority before user approval');
      expect(content).not.toContain('performed only by `/sams-agent-identity-migration` through its private deterministic runner');
    }
  });

  test('three sams-schema copies are exact and document CP-066 SQL plans plus CP-067 scalar params', () => {
    const copies = SAMS_SCHEMA_PATHS.map(path => readFileSync(path));
    expect(copies[1]).toEqual(copies[0]);
    expect(copies[2]).toEqual(copies[0]);
    for (const bytes of copies) {
      const content = bytes.toString('utf8');
      expect(content).toContain('Exact `migration_manifest` INSERT exception');
      expect(content).toContain('INSERT INTO project_meta (key, value) VALUES (?, ?)');
      expect(content).toContain('Closed ordinary `project_meta` UPDATE grammar');
      expect(content).toContain('migration_manifest_conflict');
      expect(content).toContain('signed 64-bit bigint');
      expect(content).toContain('invalid_sql_param');
    }
  });

  test('current projections preserve CP-066 and publish CP-067 as SPEC v0.21.68', () => {
    for (const path of CP066_CURRENT_GOVERNED_PATHS) {
      const content = readFileSync(path, 'utf8');
      expect(content).not.toContain('migration_source_files');
      expect(content).not.toContain('model_used');
      expect(content).toContain('migration_manifest');
    }

    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const changelog = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), 'utf8');
    expect(spec).toMatch(/^# SPEC-SAMS v0\.21\.68 — Stateful Agentic Modeling System$/mu);
    expect(spec).toContain('**Version**: 0.21.68');
    expect(spec).toContain('WRITE_ALLOWED_TABLES.project_meta` remains UPDATE-only');
    expect(spec).toContain('one exact prevalidated `migration_manifest` INSERT plan is the sole exception');
    expect(spec).toContain("SqlSecurityError.violation='invalid_sql_param'");
    expect(spec).toContain('$sams_sql_param');
    expect(changelog).toContain('## v0.21.68');
    expect(changelog).toContain('| 0.21.68 | 2026-07-19 |');
    expect(changelog).toContain('## v0.21.67');
    expect(changelog).toContain('| 0.21.67 | 2026-07-19 |');
  });
});
