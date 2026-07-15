import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES,
  CP060_REV11_BUN_FILE_MODE_CLAUSES,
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

  test('v0.21.62 preserves Rev10 and binds exact Rev11 Bun file-mode clauses only to documentary surfaces', () => {
    const { manifest } = verifiedManifest();
    const spec = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS.md'), 'utf8');
    const changelog = readFileSync(join(STATE_MODEL_ROOT, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), 'utf8');
    const installation = readFileSync(join(STATE_MODEL_ROOT, 'sams-opencode-config', 'installation.md'), 'utf8');
    expect(spec.startsWith('# SPEC-SAMS v0.21.62 — Stateful Agentic Modeling System')).toBe(true);
    expect(spec).toContain('**Version**: 0.21.62');
    expect(spec).toContain('cp060-deterministic-migration-runner');
    expect(spec).toContain('no general direct-write authority');
    expect(changelog).toContain('## v0.21.62');
    expect(changelog).toContain('## v0.21.61');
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

    const rev10Clauses = [
      '`apply --stage production --live` is the sole approved-root production writer; it internally performs the four canonical structured applies in plan order, all-project structured verification, one fresh semantic apply, semantic verification, source-integrated Full verification, and immutable Full/stage evidence.',
      'Direct live structured apply, direct live semantic apply, and rollback require `--fixture-test-only` plus proof that every target and run path is canonical, disjoint, non-linked, and outside all approved production roots; fixture authority cannot become production authority.',
      '`prepare` and production require absolute canonical package/runtime manifests with external digests, external parent package commit and annotated trust-tag authority, and exact Bun/Git executable paths and externally approved hashes; source independently validates parent HEAD/tag/spec ancestry, canonical bytes and tracked blobs, the exact parent allowlist, active semantic files, nested/deployed Git authority, and current runtime before any production read or mutation.',
      'After run-directory creation, every source `prepare` failure preserves all completed artifacts and snapshots and publishes immutable `prepare-failure.json` by create-only two-phase publication: sidecar first, JSON last as the commit marker. If source prepare PASSes but a later package-authority, prepared-review, or receipt step fails, the package similarly publishes `operator-prepare-failure.json` plus sidecar without modifying source evidence. Either failure permanently consumes the run path.',
      'A manual continuous sole-writer freeze begins before `prepare` and continues through Full; the local operator and operating system are trusted, and the package blocks accidental, agent, and procedural bypass—not malicious local-administrator deletion—so no ACL or external ledger can strengthen this trust model.',
      'Rev10 is an uncommitted pre-production candidate with three distinct authorities: semantic digest `485c38840d0471688534c8ae5c2689a7a5da7ecda5ee32d3cbd52b769a479883` is approved only for prepare/rehearsal; later exact structured-plan production approval remains absent; and external package commit + canonical manifest digest + annotated trust-tag approval remains absent. Deployed cleanliness/synchronization, prepare, and all production database access or mutation also remain absent.',
    ];
    for (const text of [spec, changelog, installation]) {
      for (const clause of rev10Clauses) expect(text).toContain(clause);
    }
    const currentRev10Sections = [
      spec.slice(spec.indexOf('The exact Rev10 production-stage and B-1R clauses are:'), spec.indexOf('Tool interfaces are designed')),
      changelog.slice(changelog.indexOf('## v0.21.61'), changelog.indexOf('## v0.21.60')),
      installation.slice(installation.indexOf('### Rev10 exact production-stage contract')),
    ];
    for (const currentRev10 of currentRev10Sections) {
      expect(currentRev10).not.toContain('independent Full verification');
      expect(currentRev10).not.toContain('independent Full');
      expect(currentRev10).not.toContain('Runtime authority uses runner-source format 3');
      expect(currentRev10).not.toContain('Runtime authority uses runner-source format 4');
      expect(currentRev10).not.toContain('exactly two digest approvals');
      expect(currentRev10).not.toContain('atomically creates immutable `prepare-failure.json`');
      expect(currentRev10).not.toContain('safe follow-up recovery');
      expect(currentRev10).not.toMatch(/After exact typed approval|the package publishes create-once `operator-production-authorization\.json`/u);
    }
    const rev10Ids = new Set([
      'rev10-sole-production-stage', 'rev10-fixture-only-direct-routes', 'rev10-package-authority',
      'rev10-prepare-failure-evidence', 'rev10-trust-boundary', 'rev10-preproduction-status',
    ]);
    const rev10Surfaces = manifest.value.files
      .filter(file => file.required_clauses.some(clause => rev10Ids.has(clause.id)))
      .map(file => file.surface_key)
      .sort();
    expect(rev10Surfaces).toEqual([
      'canonical_specification',
      'installation_documentation',
      'specification_changelog',
    ]);
    expect(manifest.value.files.filter(file => file.skill_contract !== null).every(file =>
      file.required_clauses.every(clause => !rev10Ids.has(clause.id))
    )).toBe(true);

    const b1rIds = new Set<string>(CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES.map(([id]) => id));
    const b1rSurfaces = manifest.value.files
      .filter(file => file.required_clauses.some(clause => b1rIds.has(clause.id)))
      .map(file => `${file.surface_key}:${file.role}`)
      .sort();
    expect(b1rSurfaces).toEqual([
      'canonical_specification:specification',
      'identity_migration_skill:canonical',
      'identity_migration_skill:deployed',
      'identity_migration_skill:staging',
      'installation_documentation:documentation',
      'specification_changelog:changelog',
    ]);
    for (const file of manifest.value.files.filter(file =>
      file.required_clauses.some(clause => b1rIds.has(clause.id))
    )) {
      const content = readFileSync(file.path, 'utf8');
      expect(CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES.every(([, clause]) => content.includes(clause))).toBe(true);
    }

    const rev11Ids = new Set<string>(CP060_REV11_BUN_FILE_MODE_CLAUSES.map(([id]) => id));
    const rev11Surfaces = manifest.value.files
      .filter(file => file.required_clauses.some(clause => rev11Ids.has(clause.id)))
      .map(file => `${file.surface_key}:${file.role}`)
      .sort();
    expect(rev11Surfaces).toEqual([
      'canonical_specification:specification',
      'installation_documentation:documentation',
      'specification_changelog:changelog',
    ]);
    for (const file of manifest.value.files.filter(file =>
      file.required_clauses.some(clause => rev11Ids.has(clause.id))
    )) {
      const content = readFileSync(file.path, 'utf8');
      expect(CP060_REV11_BUN_FILE_MODE_CLAUSES.every(([, clause]) => content.includes(clause))).toBe(true);
    }
    expect(manifest.value.files.filter(file => file.skill_contract !== null).every(file =>
      file.required_clauses.every(clause => !rev11Ids.has(clause.id))
    )).toBe(true);
    for (const clause of CP060_REV11_BUN_FILE_MODE_CLAUSES.map(([, text]) => text)) {
      expect([spec, changelog, installation].every(text => text.includes(clause))).toBe(true);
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
    expect(proposal).toContain('**Status**: Rev 12');
    expect(proposal).toContain('Nested structured-only source commit `4b9d2c55e5eba015a0f887931bb52f648f2151a7`');
    expect(proposal).toContain('| Rev 9 |');
    expect(proposal).toContain('| Rev 10 |');
    expect(proposal).toContain('| Rev 11 |');
    expect(proposal).not.toContain('Rev10 deliberately does not change those six skill copies');
    expect(proposal).not.toContain('`agent-identity-instructions.test.ts` remains a Rev9 equality/topology test and is not modified');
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
    const manualAcceptance = proposal.slice(
      proposal.indexOf('### 14.3 Manual acceptance'),
      proposal.indexOf('### 14.4 Commands'),
    );
    const traceability = proposal.slice(
      proposal.indexOf('## 15. Requirements Traceability'),
      proposal.indexOf('## 16. Implementation and Production Order'),
    );
    const rev10Gates = proposal.slice(
      proposal.indexOf('### 17.1 Rev10 controlling gates and blockers'),
      proposal.indexOf('## 18. Relationship to Prior Work and CP-061'),
    );
    const rev10Checkpoint = proposal.slice(proposal.indexOf('### 19.1 Rev10 current checkpoint'));
    const rev11Gates = proposal.slice(
      proposal.indexOf('### 17.2 Rev11 bounded correction gates and blockers'),
      proposal.indexOf('## 18. Relationship to Prior Work and CP-061'),
    );
    const rev11Checkpoint = proposal.slice(proposal.indexOf('### 19.2 Rev11 current checkpoint'));
    expect(
      manualAcceptance.includes('semantic prepare/rehearsal approval is distinct') &&
      !manualAcceptance.includes('exactly two future digest approvals')
    ).toBe(true);
    expect(
      traceability.includes('three non-interchangeable authorities') &&
      !traceability.includes('two approvals only')
    ).toBe(true);
    expect(
      rev10Gates.includes('Git/runner format 5') &&
      rev10Gates.includes('2,016/0, 8,688 assertions') &&
      !rev10Gates.includes('Git/runner format 3') &&
      !rev10Gates.includes('2,011/0, 8,493 assertions')
    ).toBe(true);
    expect(
      rev10Checkpoint.includes('2,016/0 with 8,688 assertions') &&
      rev10Checkpoint.includes('focused CLI integration 41/0 with 728 assertions') &&
      !rev10Checkpoint.includes('2,011/0 with 8,493 assertions')
    ).toBe(true);
    expect(
      rev11Gates.includes('Exact pure vector helper') &&
      rev11Gates.includes('No-DB prepare-path proof') &&
      rev11Gates.includes('PROHIBITED in this pass')
    ).toBe(true);
    expect(
      rev11Checkpoint.includes('exited 3 at source external-authority validation') &&
      rev11Checkpoint.includes('before run-directory creation or any production DB open') &&
      rev11Checkpoint.includes('semantic-plan bytes and approved digest remain exact and untouched')
    ).toBe(true);
    expect([
      'package static precommit PASS',
      'Deployed baseline is clean at unrelated commit `50b7868209753b0c777d47f6ab11f9080dd5731a`',
      'Canonical, staging, and deployed `sams-agent-identity-migration` skill copies are byte-equal Rev10 B-1R candidates',
      'All three state-migration skill copies remain unchanged and byte-equal',
    ].every(text => proposal.includes(text))).toBe(true);
    expect(
      proposal.includes('485c38840d0471688534c8ae5c2689a7a5da7ecda5ee32d3cbd52b769a479883') &&
      proposal.includes('No production access or mutation has occurred.')
    ).toBe(true);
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
