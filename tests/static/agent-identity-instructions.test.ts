import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parseCp060SkillForOpenCodeDiscovery } from '../../src/migration/agent-identity.js';
import { installTemplates } from '../../src/plugin/installer.js';
import matter from 'gray-matter';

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
  return content.replace(/^model_profiles:\r?\n(?:[ \t]+[^\n]*\n)*/mu, '')
    .split(/(?<=\n)/u).filter(line => !/^(model|variant):/u.test(line)).join('');
}

describe('CP-060 post-success active-skill cleanup', () => {
  test('one-time identity skill is absent while source and staging calibrated copies stay discoverable', () => {
    expect(REMOVED_IDENTITY_SKILL_PATHS.every(path => !existsSync(path))).toBe(true);

    const copies = CALIBRATED_SKILL_PATHS.map(path => readFileSync(path));
    for (const [index, bytes] of copies.entries()) {
      const content = bytes.toString('utf8');
      const discovered = parseCp060SkillForOpenCodeDiscovery(content, CALIBRATED_SKILL_PATHS[index]!);
      expect(discovered.name).toBe('sams-calibrated-sqlite-migration');
      // CP-stm-075 C07.4: the mandatory trigger survives in sentence case.
      expect(discovered.description).toContain('MUST load before');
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

  test('state-manager managed bodies match, source copies carry the recommended default, and new work routes correctly', () => {
    // CP-stm-112: a deployed manager may legitimately differ from the bundle by the user controls and
    // undeclared fields the shared resolver preserves (model, variant, profiles, disable, top_p, ...),
    // so an ambient deployed copy cannot be held to frontmatter equality. The third copy is instead an
    // owned installer fixture: a stale older body carrying user controls and the retired temperature.
    const [canonical, staging] = STATE_MANAGER_PATHS.slice(0, 2).map(path => readFileSync(path, 'utf8'));
    const owned = mkdtempSync(join(tmpdir(), 'cp112-agent-identity-'));
    let installed: string;
    try {
      mkdirSync(join(owned, 'agent'), { recursive: true });
      writeFileSync(join(owned, 'agent', 'state-manager.md'), canonical!
        .replace('You are state-manager', 'You were state-manager')
        .replace(/^model_profiles:\r?\n(?:[ \t]+[^\n]*\n)*/mu, 'model: test/custom\r\n')
        .replace(/^(mode: subagent\r?\n)/mu, '$1disable: true\ntop_p: 0.5\ntemperature: 0.3\n'));
      installTemplates(owned, join(STATE_MODEL_ROOT, 'sams', 'src', 'templates'));
      installed = readFileSync(join(owned, 'agent', 'state-manager.md'), 'utf8');
    } finally {
      rmSync(owned, { recursive: true, force: true });
    }
    const userControl = /^(model|disable|top_p):/u;
    const withoutUserControls = (content: string) =>
      content.split(/(?<=\n)/u).filter(line => !userControl.test(line)).join('');
    expect(staging).toBe(canonical);
    // Stale owned text and the retired temperature are replaced; the user's controls survive.
    expect(withoutUserControls(installed)).toBe(withoutModelLine(canonical!));
    for (const line of [/^model: test\/custom\r?$/mu, /^disable: true\r?$/mu, /^top_p: 0\.5\r?$/mu]) expect(installed).toMatch(line);
    expect(installed).not.toMatch(/^temperature:/mu);
    expect(installed).not.toContain('You were state-manager');
    const profiles = [
      { alias: 'gpt-6.1-sol', model: 'openai/gpt-6.1-sol', variant: 'xhigh' },
      { alias: 'opus-5-5', model: 'anthropic/opus-5-5', variant: 'high' },
    ];
    expect(matter(canonical!).data.model_profiles).toEqual(profiles);
    expect(matter(staging!).data.model_profiles).toEqual(profiles);
    const copies = [canonical!, staging!, installed];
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
      // CP-stm-109 C3: the row procedure moved to /sams-schema pattern 9, which this trigger calls; its rules are pinned there below.
      expect(content).toContain('load `/sams-schema` and record a `session_agents` row for each agent assessed as its pattern 9 describes');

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
      // CP-060 change 4 (moved here by CP-stm-109 C3): identity comes from the session/delegation record; agent_role from the bounded vocabulary or NULL.
      expect(content).toContain('source `agent_id` from the session and delegation record (`session_info`, `delegation_events.callee_agent_id`)');
      expect(content).toContain('set `agent_role` to a framework-established role when the vocabulary in the `session_agents` table above admits it and NULL otherwise');
      expect(content).toContain('`task_type`, `task_description`, `quality_rating`, `notes`');
      expect(content).toContain("Where an agent's identity cannot be established, write the narrative entry and the rows you can, and report the gap.");
      expect(content).toContain('surface the discrepancy for resolution and insert that row once the identity is resolved');
    }
  });

  test('current projections preserve CP-066 through CP-069 and publish CP-070 as SPEC v0.21.71', () => {
    for (const path of CP066_CURRENT_GOVERNED_PATHS) {
      const content = readFileSync(path, 'utf8');
      expect(content).not.toContain('migration_source_files');
      expect(content).not.toContain('model_used');
      expect(content).toContain('migration_manifest');
    }

    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const changelog = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), 'utf8');
    expect(spec).toMatch(/^# SPEC-SAMS v0\.21\.71 — Stateful Agentic Modeling System$/mu);
    expect(spec).toContain('**Version**: 0.21.71');
    // CP-066/CP-067 projections are unchanged by CP-068/CP-069/CP-070 and must still hold.
    expect(spec).toContain('WRITE_ALLOWED_TABLES.project_meta` remains UPDATE-only');
    expect(spec).toContain('one exact prevalidated `migration_manifest` INSERT plan is the sole exception');
    expect(spec).toContain("SqlSecurityError.violation='invalid_sql_param'");
    expect(spec).toContain('$sams_sql_param');
    expect(changelog).toContain('## v0.21.71');
    expect(changelog).toContain('| 0.21.71 | 2026-08-11 |');
    expect(changelog).toContain('## v0.21.70');
    expect(changelog).toContain('| 0.21.70 | 2026-08-10 |');
    expect(changelog).toContain('## v0.21.69');
    expect(changelog).toContain('| 0.21.69 | 2026-08-04 |');
    expect(changelog).toContain('## v0.21.68');
    expect(changelog).toContain('| 0.21.68 | 2026-07-19 |');
    expect(changelog).toContain('## v0.21.67');
    expect(changelog).toContain('| 0.21.67 | 2026-07-19 |');
  });

  test('CP-068 C-21 SPEC sites land and every preserve-verbatim record survives', () => {
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');

    // Actor-type translation is a rule with an illustrative list, not a closed table.
    expect(spec).toContain('This list is **illustrative, not exhaustive and not enforced**');
    expect(spec).not.toContain('| `principal-partner` | `agent` | Opus-level partner |');
    // Migration v11 and the forward-tolerant invariant are recorded.
    expect(spec).toContain('Migration v11 (CP-068)');
    expect(spec).toContain('**Forward-tolerant post-version role invariant (CP-068).**');
    expect(spec).toContain('must update or supersede this detector');
    // agent_role restated as an optional ACF-default taxonomy, NULL valid.
    expect(spec).toContain('**Nullable, and NULL is valid**');
    // The five published tool schemas are open strings carrying the C-08 description.
    expect(spec).not.toMatch(/"enum": \["principal", "principal-partner"/u);
    expect(
      spec.split('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.').length - 1,
    ).toBe(5);
    // Appendix DDL mirrors C-01 including the constraint name.
    expect(spec).toContain('CONSTRAINT ck_session_agents_agent_role CHECK (agent_role IN (');
    // SS9.4.6 records the approved division and the source-faithful incident account.
    expect(spec).toContain('**Identity and role sourcing (CP-068).**');
    expect(spec).toContain('no standing cross-check duty');
    expect(spec).toContain('inference from the value\'s structure, not an observed operation');

    // PRESERVE VERBATIM (CP-068 SS4.4/SS5): C-21 adds an adjacent paragraph and performs no
    // global replace. A file-wide substitution would falsify CP-060's completed record and
    // this document's authorship, so each of these must survive untouched.
    for (const preserved of [
      '**Author**: Principal-Partner',
      '**CP-060 completed identity correction boundary',
      'CP-060 format-2 authority directed by Principal-GPT',
      '**CP-060 completed data correction (not a schema migration).**',
      '**Assessment-key semantics and completed CP-060 correction**',
      'The correction preserved `sessions.primary_agent`',
      '**CP-060 completed cognitive/mechanical boundary**',
    ]) {
      expect(spec).toContain(preserved);
    }
  });

  /**
   * CP-068 T-11 — DEVIATION FROM SS4.5, STATED PLAINLY.
   *
   * SS4.5 assigns the C-11..C-17 three-rule acceptance assertions to this file. They are
   * carried here as SS4.5 directs. The broader T-11 obligation SS10.1 actually specifies —
   * per-asset C-18 propagation parity across source, staging and prepared config, plus the
   * SS5 single-home presence guards — lives in `cp068-propagation-parity.test.ts`, because
   * it must run at SS11 step 8 while this file's SPEC-version pins could only be updated at
   * step 9. The coverage is deliberately duplicated rather than divided; an auditor should
   * read both files together.
   */
  test('T-11 three-rule acceptance over the seven generic bodies (SS4.5 placement)', () => {
    const bodies = [
      join(STATE_MODEL_ROOT, 'sams', 'src', 'prompts', 'system-instructions', 'base.md'),
      join(STATE_MODEL_ROOT, 'sams', 'src', 'prompts', 'system-instructions', 'state-update.md'),
      join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'agent', 'state-manager.md'),
      ...['sams-state-update', 'sams-schema', 'state-migration', 'sams-calibrated-sqlite-migration'].map(skill =>
        join(STATE_MODEL_ROOT, 'sams', 'src', 'templates', 'skills', skill, 'SKILL.md'),
      ),
    ].map(path => readFileSync(path, 'utf8'));
    expect(bodies).toHaveLength(7);

    for (const body of bodies) {
      // Rule 1 — the retired ROLE VALUE is absent everywhere, examples included.
      expect(body).not.toContain('principal-partner');
      // Stale material, which is the real objective rather than stale spelling.
      expect(body).not.toContain('**Role derivation**');
      expect(body).not.toContain('Historical-only mapping');
      expect(body).not.toContain('state-updater');
      expect(body).not.toContain('lowercase slug');
      expect(body).not.toContain('No-Rerun Boundary');
    }

    // Rule 2 — marked agent-ID examples are permitted and survive. CP-stm-075 C03 moved the
    // caller attribution example from the State-update layer into the shared skill.
    expect(bodies[3]).toContain("'associate-opus'");
    expect(bodies[4]).toContain("'partner-opus'");
    expect(bodies[3]).toContain('on_behalf_of_actor_id: "Principal-Opus"');

    // Rule 3 — situated provenance is permitted. Every body carries a creation or edit
    // attribution line in the current `<agent> <timestamp>` form. CP-stm-075 C14 keeps only
    // the latest edit line in each prompt it edits, so historical CP-060 lines are no longer
    // this rule's premise. Rule 1 stays scoped to the retired role value, which is why
    // provenance naming any CP never fails it.
    const attributionForm =
      /(?:Edited by|Author): [A-Z][A-Za-z]*-[A-Za-z]+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?[+-]\d{2}:\d{2}/u;
    for (const body of bodies) {
      const attribution = body.split('\n').filter(line => /Edited by:|^Author:/u.test(line));
      expect(attribution.length).toBeGreaterThan(0);
      for (const line of attribution) expect(line).toMatch(attributionForm);
    }
  });
});
