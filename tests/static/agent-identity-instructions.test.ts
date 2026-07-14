import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES,
  compileCp060DocumentaryContractManifest,
  parseDocumentaryContractManifest,
  parseCp060SkillForOpenCodeDiscovery,
  verifyCp060DocumentaryContract,
  verifyCp060SkillForDocumentaryContract,
} from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_CONFIG_ROOT = resolve(
  process.env.XDG_CONFIG_HOME ?? 'C:\\ai-work\\DTD\\test-home\\config',
  'opencode',
);

function authority() {
  return compileCp060DocumentaryContractManifest({
    stateModelRoot: STATE_MODEL_ROOT,
    deployedConfigRoot: DEPLOYED_CONFIG_ROOT,
  });
}

describe('CP-060 documentary instruction authority', () => {
  test('production manifest verifies all 24 actual surfaces and seven equality groups', () => {
    const manifest = authority();
    expect(manifest.value.format_version).toBe(3);
    expect(manifest.value.files).toHaveLength(24);
    expect(manifest.value.equality_groups).toHaveLength(7);
    expect(manifest.value.installer_mappings).toHaveLength(5);

    const oldFormat = structuredClone(manifest.value) as unknown as Record<string, unknown>;
    oldFormat.format_version = 2;
    expect(() => parseDocumentaryContractManifest(
      new TextEncoder().encode(`${JSON.stringify(oldFormat, null, 2)}\n`),
    )).toThrow(/strict validation/i);

    const observations = verifyCp060DocumentaryContract(manifest.value);
    expect(observations).toHaveLength(24);

    for (const group of manifest.value.equality_groups) {
      const members = observations.filter(observation => observation.equality_group === group.id);
      expect(members.map(member => member.path).sort()).toEqual([...group.member_paths].sort());
      expect(new Set(members.map(member => member.normalized_sha256)).size).toBe(1);
    }
  });

  test('state-manager equality permits only the production model-frontmatter normalization', () => {
    const manifest = authority();
    const group = manifest.value.equality_groups.find(candidate => candidate.id === 'state-manager-prompt');
    expect(group?.normalization).toBe('model_frontmatter');
    expect(group?.member_paths).toHaveLength(3);

    const observations = verifyCp060DocumentaryContract(manifest.value)
      .filter(observation => observation.equality_group === 'state-manager-prompt');
    expect(new Set(observations.map(observation => observation.normalized_sha256)).size).toBe(1);
  });

  test('every managed skill is discoverable through the production OpenCode-equivalent parser', () => {
    const manifest = authority().value;
    const skills = manifest.files.filter(file => file.skill_contract !== null);
    expect(skills).toHaveLength(12);
    for (const file of skills) {
      const discovered = parseCp060SkillForOpenCodeDiscovery(readFileSync(file.path, 'utf8'), file.path);
      expect(discovered.name).toBe(file.skill_contract!.expected_name);
      expect(typeof discovered.description).toBe('string');
      expect(discovered.description!.length).toBeGreaterThanOrEqual(file.skill_contract!.minimum_description_chars);
      for (const heading of file.skill_contract!.required_headings) expect(discovered.headings).toContain(heading);
    }
  });

  test('production skill structure rejects absent/wrong frontmatter, heading-only, and clause padding', () => {
    const file = authority().value.files.find(candidate =>
      candidate.surface_key === 'identity_migration_skill' && candidate.role === 'canonical'
    )!;
    const contract = file.skill_contract!;
    const root = mkdtempSync(join(tmpdir(), 'cp060-skill-structure-'));
    const directory = join(root, contract.expected_name);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'SKILL.md');
    const description = 'One-time CP-060 migration guidance with two approvals and a private deterministic executor for exact recovery.';
    const headings = contract.required_headings.map((heading, index) => `${index === 0 ? '#' : '##'} ${heading}`).join('\n\n');
    try {
      expect(() => parseCp060SkillForOpenCodeDiscovery(`# Missing frontmatter\n${headings}`, path)).toThrow();

      const wrongName = `---\nname: wrong-name\ndescription: ${description}\n---\n${headings}`;
      // OpenCode's loader accepts a string name independent of directory; the
      // CP-060 documentary contract adds the exact directory/name requirement.
      expect(parseCp060SkillForOpenCodeDiscovery(wrongName, path).name).toBe('wrong-name');
      expect(() => verifyCp060SkillForDocumentaryContract(wrongName, path, contract))
        .toThrow('does not match documentary authority');

      const missingDescription = `---\nname: ${contract.expected_name}\n---\n${headings}`;
      expect(parseCp060SkillForOpenCodeDiscovery(missingDescription, path).description).toBeUndefined();
      expect(() => verifyCp060SkillForDocumentaryContract(missingDescription, path, contract))
        .toThrow('description is required');

      const blockDescription = `---\nname: ${contract.expected_name}\ndescription: |\n  One-time CP-060 migration with two approvals, a private deterministic executor,\n  exact-prefix recovery, and independent Full verification.\n---\n${headings}`;
      expect(parseCp060SkillForOpenCodeDiscovery(blockDescription, path).description)
        .toContain('private deterministic executor');

      const frontmatter = `---\nname: ${contract.expected_name}\ndescription: ${description}\n---\n\n`;
      expect(() => verifyCp060SkillForDocumentaryContract(`${frontmatter}${headings}\n`, path, contract))
        .toThrow('heading-only or clause-padded');
      const clauses = file.required_clauses.map(clause => clause.exact_text);
      const padded = `${frontmatter}${headings}\n\n${Array.from({ length: 20 }, () => clauses[0]).join('\n\n')}`;
      expect(() => verifyCp060SkillForDocumentaryContract(padded, path, contract))
        .toThrow('heading-only or clause-padded');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('synchronized but structurally invalid identity skills fail the production verifier', () => {
    const compiled = authority();
    const manifest = structuredClone(compiled.value);
    const root = mkdtempSync(join(tmpdir(), 'cp060-synchronized-invalid-'));
    const paths: string[] = [];
    try {
      for (const file of manifest.files.filter(candidate => candidate.surface_key === 'identity_migration_skill')) {
        const directory = join(root, file.role, 'sams-agent-identity-migration');
        mkdirSync(directory, { recursive: true });
        const path = join(directory, 'SKILL.md');
        const clauses = file.required_clauses.map(clause => clause.exact_text).join('\n\n');
        writeFileSync(path, `# Synchronized invalid skill\n\n${clauses}\n\n${'Operational padding without discoverable frontmatter.\n'.repeat(12)}`);
        file.path = path;
        paths.push(path);
      }
      manifest.equality_groups.find(group => group.id === 'identity-skill')!.member_paths = paths;
      expect(() => verifyCp060DocumentaryContract(manifest)).toThrow('OpenCode name/description schema');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Fresh MEDIUM runtime fence is present on every state-manager and state-migration surface', () => {
    const files = authority().value.files.filter(file =>
      file.surface_key === 'state_manager_prompt' || file.surface_key === 'state_migration_skill'
    );
    expect(files).toHaveLength(6);
    for (const file of files) {
      const content = readFileSync(file.path, 'utf8');
      expect(content).toContain('The exact CP-060 138-row `session_agents` rekey is performed only by `/sams-agent-identity-migration` through its private deterministic runner; never execute it inline through ordinary `sams_sql`.');
      expect(content).toContain('The `/state-migration` Agent-State annex governs interpretive legacy preservation and activation only; it does not execute the CP-060 assessment-key rekey.');
    }
  });

  test('all identity and state-migration skill copies bind the sole legacy null-subject preimage', () => {
    const clause = "The sole bounded legacy-tag-only semantic preimage is `state-model:374`: both subject fields are NULL and its exact ordered tags contain one `principal-partner`; CP-060 replaces that tag in place, sets `subject_type='agent'` and `subject_id='partner-opus'`, and requires the exact governed UPDATE field order `tags, subject_type, subject_id`.";
    const files = authority().value.files.filter(file =>
      file.surface_key === 'identity_migration_skill' || file.surface_key === 'state_migration_skill'
    );
    expect(files).toHaveLength(6);
    for (const file of files) expect(readFileSync(file.path, 'utf8')).toContain(clause);
  });

  test('all identity and state-migration skill copies bind the sole legacy stored-hash preimage', () => {
    const clause = 'The sole bounded legacy stored-hash semantic preimage is `state-model:486`: CP-060 requires stored `content_hash=7d8336a19d548dec8d32ab86194dbc3a0472fe3b284628eb14cf9e7dd7a0f05d` and recomputed `normalized_content_hash=790968a6857156f85246af7cc55b5ba54cbe55b1c707629223d9e65b3d72047a` only for that exact UPDATE before/after authority, preserves raw content and both hash strings unchanged, and grants no content-hash repair or general mismatch authority.';
    const files = authority().value.files.filter(file =>
      file.surface_key === 'identity_migration_skill' || file.surface_key === 'state_migration_skill'
    );
    expect(files).toHaveLength(6);
    for (const file of files) expect(readFileSync(file.path, 'utf8')).toContain(clause);
  });

  test('all identity and state-migration skill copies bind the Rev9 principal director and rejected-plan gates', () => {
    const clauses = [
      'CP-060 format-2 authority directed by Principal-GPT requires `on_behalf_of_actor_type=principal`, `on_behalf_of_actor_id=Principal-GPT`, and `acf_role=Principal-GPT`; `principal-partner` is not valid for that director tuple.',
      'The compiler carries `on_behalf_of_actor_type` from the validated semantic plan into every governed core call; it never hard-codes `principal-partner`.',
      "Governed core storage continues to normalize the boundary role to `actor_type='agent'`; CP-060 does not rewrite historical stored actor fields.",
      'The proposed semantic-plan digest `5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df` was audit-rejected before approval and must not be prepared, rehearsed, executed, or reused as authority.',
      'The final Rev8 read-only census found twelve plan-bound protected Partner-GPT structured rows: nine in opencode-pr, two in state-model, one in agentic-design, and zero in context-management; future execution remains targets/snapshot-bound and stops on drift.',
      'Before requesting approval of a regenerated semantic-plan digest, freeze an immutable, hash-identified, explicitly non-authoritative appendix containing the evidence and reasoning for the opencode-pr Partner-Opus profile disposition and content; the appendix supports human review but is not semantic-plan authority.',
    ];
    const files = authority().value.files.filter(file =>
      file.surface_key === 'identity_migration_skill' || file.surface_key === 'state_migration_skill'
    );
    expect(files).toHaveLength(6);
    for (const file of files) {
      const content = readFileSync(file.path, 'utf8');
      for (const clause of clauses) expect(content).toContain(clause);
    }
  });

  test('all identity migration skill copies bind the substantive Rev10 production boundary', () => {
    const clauses = [
      'Approved-root production uses exactly one source-owned command: `apply --stage production --live`; operators never assemble direct live stages.',
      'The source production command internally performs the four canonical structured applies in plan order, all-project structured verification, one fresh semantic apply, semantic verification, and source-integrated Full verification.',
      'Direct live structured apply, direct live semantic apply, and rollback are fixture-test-only; every fixture target and run path must be canonical, disjoint, non-linked, and outside all approved production roots, and fixture authority can never become production authority.',
      'Production permits no automatic rollback, recovery, retry, resume, or second attempt; any failure preserves evidence and requires separately approved future authority.',
      'Production requires external approval of the exact package commit, canonical package-manifest digest, and annotated trust tag, plus a continuous manual sole-writer freeze from before prepare through source-integrated Full PASS.',
      'The semantic-plan digest remains prepare/rehearsal authority and the later structured-plan digest remains production-plan authority; neither substitutes for external package commit/manifest/tag approval.',
      'Ordinary post-Full project-status closeout is performed through state-manager after migration PASS and remains outside the migration packet and Full acceptance boundary.',
    ];
    const files = authority().value.files.filter(file => file.surface_key === 'identity_migration_skill');
    expect(files).toHaveLength(3);
    for (const file of files) {
      const content = readFileSync(file.path, 'utf8');
      for (const clause of clauses) expect(content).toContain(clause);
      expect(CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES.every(([, clause]) => content.includes(clause))).toBe(true);
      expect(content).toContain('Production requires exactly two plan-digest approvals, plus separate package-authority approval:');
      expect(content).toContain('Separately approve the exact parent package commit, canonical package-manifest SHA-256, and annotated trust tag.');
      expect(content).not.toContain('Production requires exactly two explicit user approvals:');
      expect(content).not.toContain('Run `apply --stage semantic` once for the whole packet.');
      expect(content).not.toContain('complete independent Full verification');
      expect(
        !content.includes('runner-source format-4') &&
        !content.includes('provide the exact typed production approval') &&
        !content.includes('--operator-production-authorization') &&
        content.includes('PowerShell inherits the attached console, performs no prompt or stdout parsing')
      ).toBe(true);
    }
  });

  test('state-migration skill copies remain byte-equal and contain no stale production commands', () => {
    const files = authority().value.files.filter(file => file.surface_key === 'state_migration_skill');
    expect(files).toHaveLength(3);
    const contents = files.map(file => readFileSync(file.path, 'utf8').replaceAll('\r\n', '\n'));
    expect(new Set(contents).size).toBe(1);
    for (const content of contents) {
      expect(content).not.toContain('apply --stage semantic');
      expect(content).not.toContain('apply --stage production');
      expect(content).not.toContain('independent Full');
    }
  });

  test('managed instruction surfaces contain no quiet-worker or broad direct-core grant', () => {
    const manifest = authority().value;
    const instructionFiles = manifest.files.filter(file =>
      file.role === 'canonical' || file.role === 'staging' || file.role === 'deployed'
    );
    const forbidden = [
      /\bquiet worker\b/iu,
      /\b(?:agents|state-manager)\s+(?:may|can|must)\s+call\s+(?:writeEntry|updateEntry|supersedeEntry)\s+directly\b/iu,
      /\bgeneral direct-core access (?:is|remains) (?:allowed|authorized|available)\b/iu,
      /\bstate-manager (?:alone|solely) determines the persistence objective\b/iu,
    ];
    for (const file of instructionFiles) {
      const content = readFileSync(file.path, 'utf8');
      for (const pattern of forbidden) expect(content).not.toMatch(pattern);
    }
  });
});
