import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  compileCp060DocumentaryContractManifest,
  verifyCp060DocumentaryContract,
} from '../../src/migration/agent-identity.js';

const STATE_MODEL_ROOT = resolve(import.meta.dir, '../../..');
const DEPLOYED_CONFIG_ROOT = resolve(
  process.env.XDG_CONFIG_HOME ?? 'C:\\ai-work\\DTD\\test-home\\config',
  'opencode',
);

function verifiedManifest() {
  const manifest = compileCp060DocumentaryContractManifest({
    stateModelRoot: STATE_MODEL_ROOT,
    deployedConfigRoot: DEPLOYED_CONFIG_ROOT,
  });
  return { manifest, observations: verifyCp060DocumentaryContract(manifest.value) };
}

describe('CP-060 documentary and SPEC acceptance', () => {
  test('production manifest verifies docs, installer, SPEC, and changelog without caller labels', () => {
    const { manifest, observations } = verifiedManifest();
    const documentaryRoles = new Set(['installer', 'documentation', 'specification', 'changelog']);
    const expected = manifest.value.files.filter(file => documentaryRoles.has(file.role));
    const observedPaths = new Set(observations.map(observation => observation.path.toLowerCase()));
    expect(expected.every(file => observedPaths.has(file.path.toLowerCase()))).toBe(true);
    expect(manifest.value.installer_mappings.map(mapping => mapping.id)).toEqual([
      'identity-skill',
      'state-migration-skill',
      'schema-skill',
      'state-update-skill',
      'state-manager-prompt',
    ]);
  });

  test('canonical SPEC and changelog are exactly advanced to v0.21.60', () => {
    verifiedManifest();
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const changelog = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), 'utf8');
    expect(spec.startsWith('# SPEC-SAMS v0.21.60 — Stateful Agentic Modeling System')).toBe(true);
    expect(spec).toContain('**Version**: 0.21.60');
    expect(spec).toContain('cp060-deterministic-migration-runner');
    expect(spec).toContain('no general direct-write authority');
    expect(changelog).toContain('## v0.21.60');
    expect(changelog).toContain('No schema change');
    expect(changelog).toContain('CP-061 Gate A documentary reconciliation');
    expect(changelog).toContain('no CP-061 implementation dependency');
    expect(changelog).toContain("Corrects migration invariants and adoption verification to COMPLETE transfer, all ten checks, and `migration_status='adopted'`.");
    for (const text of [spec, changelog]) {
      expect(text).toContain('The protected structured baseline includes every pre-existing exact `partner-opus` and exact `partner-gpt` `session_agents` row, each bound by all nine stored fields.');
      expect(text).toContain('Partner-GPT fresh means no inherited Principal-Partner or Partner-Opus profile/history and no CP-060 action; legitimate later Partner-GPT `session_agents` assessments remain protected evidence.');
      expect(text).toContain("The sole bounded legacy-tag-only semantic preimage is `state-model:374`: both subject fields are NULL and its exact ordered tags contain one `principal-partner`; CP-060 replaces that tag in place, sets `subject_type='agent'` and `subject_id='partner-opus'`, and requires the exact governed UPDATE field order `tags, subject_type, subject_id`.");
      expect(text).toContain('The sole bounded legacy stored-hash semantic preimage is `state-model:486`: CP-060 requires stored `content_hash=7d8336a19d548dec8d32ab86194dbc3a0472fe3b284628eb14cf9e7dd7a0f05d` and recomputed `normalized_content_hash=790968a6857156f85246af7cc55b5ba54cbe55b1c707629223d9e65b3d72047a` only for that exact UPDATE before/after authority, preserves raw content and both hash strings unchanged, and grants no content-hash repair or general mismatch authority.');
      expect(text).toContain('CP-060 format-2 authority directed by Principal-GPT requires `on_behalf_of_actor_type=principal`, `on_behalf_of_actor_id=Principal-GPT`, and `acf_role=Principal-GPT`; `principal-partner` is not valid for that director tuple.');
      expect(text).toContain('The final Rev8 read-only census found twelve plan-bound protected Partner-GPT structured rows: nine in opencode-pr, two in state-model, one in agentic-design, and zero in context-management; future execution remains targets/snapshot-bound and stops on drift.');
      expect(text).toContain('Before requesting approval of a regenerated semantic-plan digest, freeze an immutable, hash-identified, explicitly non-authoritative appendix containing the evidence and reasoning for the opencode-pr Partner-Opus profile disposition and content; the appendix supports human review but is not semantic-plan authority.');
    }
  });

  test('SPEC and initial-migration guide use the five invariants, ten checks, and direct adopted completion', () => {
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const guide = readFileSync(join(STATE_MODEL_ROOT, 'sams-opencode-config', 'initial-migration.md'), 'utf8');
    const specMigration = spec.slice(spec.indexOf('### 9.1 Principles and Invariants'), spec.indexOf('### 9.2 Adoption States'));
    const specGate = spec.slice(spec.indexOf('#### 9.4.5 Post-Migration Verification Gate'), spec.indexOf('#### 9.4.6 State-Manager Dual Output Protocol'));
    const specSkill = spec.slice(spec.indexOf('### 9.8 /state-migration Skill Requirements'), spec.indexOf('### 9.9 Database Backup and Recovery'));
    for (const text of [specMigration, guide]) {
      for (const invariant of ['COMPLETE transfer', 'Source preservation', 'Provenance required', 'No silent deletion', 'Idempotency']) {
        expect(text).toContain(invariant);
      }
    }
    const checks = [
      'Source manifest coverage', 'Count sanity', 'Segment continuity', 'Spot checks', 'Temporal check',
      'Embedding status', 'ALWAYS_LOADED audit', 'Section distribution', 'Search check', 'Migration report',
    ];
    for (const text of [specGate, specSkill, guide]) {
      for (const check of checks) expect(text).toContain(check);
      expect(text).toContain("migration_status='adopted'");
      expect(text).not.toContain("advances to `'verified'`");
      expect(text).not.toContain('Six-check procedure');
      expect(text).not.toContain('Six checks');
    }
  });

  test('production documentary verifier rejects stale six-check and verified-completion wording', () => {
    const compiled = verifiedManifest().manifest;
    const cases = [
      {
        surface: 'initial_migration_documentation' as const,
        stale: 'Six checks',
        message: 'stale-six-checks',
      },
      {
        surface: 'canonical_specification' as const,
        stale: "migration status to `'verified'`",
        message: 'stale-verified-status',
      },
    ];
    for (const item of cases) {
      const manifest = structuredClone(compiled.value);
      const file = manifest.files.find(candidate => candidate.surface_key === item.surface)!;
      const root = mkdtempSync(join(tmpdir(), 'cp060-stale-document-'));
      try {
        const path = join(root, basename(file.path));
        writeFileSync(path, `${readFileSync(file.path, 'utf8')}\n${item.stale}\n`);
        file.path = path;
        expect(() => verifyCp060DocumentaryContract(manifest)).toThrow(item.message);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test('CP-060 checkpoint records implementation evidence without claiming production', () => {
    const proposal = readFileSync(
      join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'proposal', 'pending', 'CP-060-agent-identity-migration.md'),
      'utf8',
    );
    expect(proposal).toContain('**Status**: Rev 9');
    expect(proposal).toContain('nested SAMS `ad5ffeb`');
    expect(proposal).toContain('nested SAMS `597c644`');
    expect(proposal).toContain('Rev6 protected baselines');
    expect(proposal).toContain('Gate-A CP-061 Rev8 documentary reconciliation committed separately at `ee87ba8`');
    expect(proposal).toContain('semantic format 2, 32 dispositions');
    expect(proposal).toContain('4892ae72e4cee14f27a75dbe9676cc546460dfed39f579fd96bd383dd81ffa9d');
    expect(proposal).toContain('8813856c28a40faa5f3299271ae4c136fb3aee6e0732b8614ab4cb09141cec4d');
    expect(proposal).toContain('cda4655a930e77c6f0ac15ea56cb3c2d79b7007ab1d7cddef59bae694453b9c3');
    expect(proposal).toContain('5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df');
    expect(proposal).toContain('One unapproved semantic plan and digest were generated, then audit-rejected before approval; there is no approved semantic plan or digest, no prepare, snapshots/run directory, representative rehearsal, structured plan, write-capable production DB/state access, repair, execution, or mutation.');
  });

  test('all three read-only census reports remain byte-identical evidence', () => {
    for (const [name, expectedBytes, expectedHash] of [
      ['semantic-census-failure.md', 5_764, '4892ae72e4cee14f27a75dbe9676cc546460dfed39f579fd96bd383dd81ffa9d'],
      ['semantic-census-failure-rev7.md', 10_769, '8813856c28a40faa5f3299271ae4c136fb3aee6e0732b8614ab4cb09141cec4d'],
      ['semantic-hash-census.md', 15_546, 'cda4655a930e77c6f0ac15ea56cb3c2d79b7007ab1d7cddef59bae694453b9c3'],
    ] as const) {
      const bytes = readFileSync(join(
        STATE_MODEL_ROOT,
        'Artifacts_Agents',
        'migration',
        'cp-060',
        'semantic-plan-proposed',
        name,
      ));
      expect(bytes.byteLength).toBe(expectedBytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expectedHash);
    }
  });
});
